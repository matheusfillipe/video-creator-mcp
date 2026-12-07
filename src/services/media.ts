import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { config } from "../config.js";
import { cacheId } from "../lib/cacheId.js";
import { ExecError, run } from "../lib/exec.js";
import { unlinkIfExists } from "../lib/fs.js";
import { withLock } from "../lib/lock.js";
import { extForContentType } from "../lib/mime.js";
import { assertSafeUrl } from "../lib/net.js";
import { Limiter } from "../lib/queue.js";
import type { MediaMeta, MediaSummary, ProbeInfo } from "../types.js";
import { cookieArgs } from "./cookies.js";
import { ytdlpExtractorArgs, ytdlpFailure } from "./ytdlp.js";

const MIN_VALID_BYTES = 100;

// Range downloads re-encode their cut boundaries (ffmpeg), so a burst of concurrent
// downloads from one agent can exhaust the pod's memory. Cap how many run at once.
const downloadLimiter = new Limiter(config.downloadConcurrency);
const DIRECT_MEDIA_RE =
  /^(https?:\/\/).+\.(mp4|webm|mov|mkv|avi|mp3|wav|m4a|ogg|flac|jpg|jpeg|png|webp|gif)(\?.*)?$/i;
const TWITTER_RE = /twitter\.com|x\.com|t\.co/i;

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
}
interface FfprobeOutput {
  format?: { duration?: string; size?: string };
  streams?: FfprobeStream[];
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function cachePath(mediaId: string, ext: string): string {
  return join(config.mediaCacheDir, `${mediaId}${ext}`);
}

function metaPath(mediaId: string): string {
  return join(config.mediaCacheDir, `${mediaId}.meta.json`);
}

export function parseFrameRate(raw: string | undefined | null): number {
  if (!raw) return 30;
  const slash = raw.indexOf("/");
  if (slash === -1) {
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : 30;
  }
  const numerator = Number(raw.slice(0, slash));
  const denominator = Number(raw.slice(slash + 1));
  if (Number.isFinite(numerator) && Number.isFinite(denominator) && denominator !== 0) {
    return numerator / denominator;
  }
  return 30;
}

export async function probeInfo(filePath: string): Promise<ProbeInfo> {
  const { stdout } = await run("ffprobe", [
    "-v",
    "quiet",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    filePath,
  ]);
  const data = JSON.parse(stdout) as FfprobeOutput;
  const video = data.streams?.find((stream) => stream.codec_type === "video");
  const audio = data.streams?.find((stream) => stream.codec_type === "audio");
  return {
    duration: Number(data.format?.duration ?? 0),
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    codec: video?.codec_name ?? "",
    fps: parseFrameRate(video?.r_frame_rate),
    hasAudio: audio !== undefined,
    size: Number(data.format?.size ?? 0),
  };
}

export async function saveMeta(mediaId: string, meta: MediaMeta): Promise<void> {
  await writeFile(metaPath(mediaId), JSON.stringify(meta, null, 2));
}

// Every read refreshes the item's age, so the cache sweep evicts what has gone unused rather
// than what was made long ago.
export async function loadMeta(mediaId: string): Promise<MediaMeta | null> {
  try {
    const raw = await readFile(metaPath(mediaId), "utf-8");
    const now = new Date();
    await utimes(metaPath(mediaId), now, now);
    return JSON.parse(raw) as MediaMeta;
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

// Maps an idSeed to the media_id it hashes to: the one place that derivation happens, so
// a caller can check the cache for a piece of content before producing it.
export function mediaIdFor(idSeed: string): string {
  return cacheId(idSeed);
}

export async function getCached(mediaId: string): Promise<MediaMeta | null> {
  const meta = await loadMeta(mediaId);
  if (!meta) return null;
  try {
    await stat(meta.path);
    return meta;
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

// Repeat a cached clip `count` times with ffmpeg stream-copy — no re-render, keeps the
// original audio. Turns an N-times loop from N headless-chrome renders into one ~instant copy.
export async function loopMedia(
  mediaId: string,
  count: number,
  audio: boolean,
): Promise<{ buffer: Buffer; filename: string }> {
  const meta = await loadMeta(mediaId);
  if (!meta) {
    throw new Error(`Unknown media_id "${mediaId}" — download it first with video_download_media.`);
  }
  const filename = `loop-${mediaId}-${count}x.mp4`;
  const outFile = join(config.mediaCacheDir, filename);
  const args = ["-y", "-stream_loop", String(count - 1), "-i", meta.path, "-c", "copy"];
  if (!audio) args.push("-an");
  args.push("-movflags", "+faststart", outFile);
  await run("ffmpeg", args, { timeoutMs: 120_000 });
  const buffer = await readFile(outFile);
  await unlinkIfExists(outFile);
  return { buffer, filename };
}

// yt-dlp `--download-sections` value for a [start, end] window, or null for the whole file.
export function sectionArg(start: number | undefined, end: number | undefined): string | null {
  if (start === undefined && end === undefined) return null;
  const from = start ?? 0;
  return end !== undefined ? `*${from}-${end}` : `*${from}-inf`;
}

// Muted clips (e.g. tier-list segments) skip the audio stream entirely — smaller, faster.
export function ytdlpFormat(audio: boolean): string {
  return audio
    ? config.ytdlp.format
    : "bestvideo[height<=720][ext=mp4]/bestvideo[height<=720]/bestvideo/best[height<=720]/best";
}

async function removeRaw(mediaId: string): Promise<void> {
  const files = await readdir(config.mediaCacheDir);
  for (const name of files) {
    if (name.startsWith(`raw_${mediaId}`)) {
      await unlinkIfExists(join(config.mediaCacheDir, name));
    }
  }
}

async function ytdlpDownload(
  url: string,
  outFile: string,
  options: { section: string | null; audio: boolean },
): Promise<void> {
  const args = [
    "-f",
    ytdlpFormat(options.audio),
    "--merge-output-format",
    "mp4",
    "-o",
    outFile,
    "--max-filesize",
    "500M",
    "--no-playlist",
    "--concurrent-fragments",
    "4",
  ];
  // --force-keyframes-at-cuts re-encodes the boundary GOPs so the section is exactly the
  // requested window; without it yt-dlp snaps to keyframes and clips come out short.
  if (options.section)
    args.push("--download-sections", options.section, "--force-keyframes-at-cuts");
  args.push(...(await cookieArgs()));
  if (TWITTER_RE.test(url)) {
    args.push("--extractor-args", "twitter:api=syndication");
  }
  args.push(...ytdlpExtractorArgs(url));
  args.push(url);
  try {
    await run(config.ytdlp.path, args, { timeoutMs: 600_000 });
  } catch (error) {
    throw ytdlpFailure(error) ?? error;
  }
}

interface RawFetch {
  file: string;
  preTrimmed: boolean;
}

async function fetchRaw(
  url: string,
  mediaId: string,
  spec: { start?: number; end?: number; audio: boolean },
): Promise<RawFetch> {
  if (DIRECT_MEDIA_RE.test(url) && !TWITTER_RE.test(url)) {
    const ext = extname(url.split("?")[0] ?? "").toLowerCase() || ".mp4";
    const rawFile = join(config.mediaCacheDir, `raw_${mediaId}${ext}`);
    await run("curl", ["-sL", "--max-redirs", "5", "-o", rawFile, "--max-time", "300", url]);
    return { file: rawFile, preTrimmed: false };
  }

  const rawFile = join(config.mediaCacheDir, `raw_${mediaId}.mp4`);
  const section = sectionArg(spec.start, spec.end);

  // Fast path: fetch only the requested window via range requests — no full download and
  // no separate trim. Some sources/formats reject sections, so fall back to full + trim.
  if (section) {
    try {
      await ytdlpDownload(url, rawFile, { section, audio: spec.audio });
      return { file: rawFile, preTrimmed: true };
    } catch (error) {
      if (!(error instanceof ExecError)) throw error;
      await removeRaw(mediaId);
      console.error(`[media] range download failed for ${url}, falling back to full+trim`);
    }
  }

  try {
    await ytdlpDownload(url, rawFile, { section: null, audio: spec.audio });
  } catch (error) {
    await removeRaw(mediaId);
    throw error;
  }
  return { file: rawFile, preTrimmed: false };
}

async function trimMedia(
  rawFile: string,
  mediaId: string,
  start: number | undefined,
  end: number | undefined,
): Promise<string> {
  const outFile = cachePath(mediaId, ".mp4");
  const args = ["-y", "-i", rawFile];
  if (start !== undefined && start > 0) args.push("-ss", String(start));
  if (end !== undefined) args.push("-to", String(end));
  // -g 30 forces a keyframe every 30 frames (~1s @ 30fps). hyperframes' chrome rasterizer
  // can't reliably seek clips whose keyframe interval is several seconds — segments fail
  // with a "sparse keyframes" warning and the slideshow ends with a black/freeze tail.
  args.push(
    "-c:v",
    "libx264",
    "-g",
    "30",
    "-keyint_min",
    "30",
    "-c:a",
    "aac",
    "-movflags",
    "+faststart",
    outFile,
  );
  await run("ffmpeg", args, { timeoutMs: 300_000 });
  if (outFile !== rawFile) {
    await unlinkIfExists(rawFile);
  }
  return outFile;
}

const DATA_URL_RE = /^data:([^;,]+);base64,(.+)$/s;

async function storeDataUrl(url: string): Promise<MediaMeta> {
  const [, contentType = "", payload = ""] = DATA_URL_RE.exec(url) ?? [];
  const ext = extForContentType(contentType);
  if (!ext) {
    throw new Error("A data: URL must be base64 video, audio or an image, like data:audio/mpeg");
  }
  const buffer = Buffer.from(payload, "base64");
  return writeMediaFromBuffer({ idSeed: url, buffer, ext, sourceUrl: `data:${contentType}` });
}

export async function downloadMedia(params: {
  url: string;
  start?: number;
  end?: number;
  audio?: boolean;
}): Promise<MediaMeta> {
  const { url, start, end } = params;
  const audio = params.audio ?? true;
  if (url.startsWith("data:")) return storeDataUrl(url);
  await assertSafeUrl(url);
  const mediaId = cacheId(url, start ?? null, end ?? null, audio ? "a" : "v");

  return withLock(mediaId, async () => {
    const cached = await getCached(mediaId);
    if (cached) return cached;

    return downloadLimiter.run(async () => {
      await mkdir(config.mediaCacheDir, { recursive: true });
      const { file: rawFile, preTrimmed } = await fetchRaw(url, mediaId, { start, end, audio });

      const rawStat = await stat(rawFile).catch(() => null);
      if (!rawStat) {
        throw new Error(`Download failed: no output file at ${rawFile}`);
      }
      if (rawStat.size < MIN_VALID_BYTES) {
        await unlinkIfExists(rawFile);
        throw new Error(`Download produced an empty file (${rawStat.size} bytes) from ${url}`);
      }

      const needTrim = !preTrimmed && ((start !== undefined && start > 0) || end !== undefined);
      const isAudioOnly = /\.(mp3|wav|m4a|ogg|flac)(\?.*)?$/i.test(url);
      const isImage = /\.(jpg|jpeg|png|webp|gif)(\?.*)?$/i.test(url);
      let outFile: string;
      if (needTrim) {
        outFile = await trimMedia(rawFile, mediaId, start, end);
      } else if (!isAudioOnly && !isImage) {
        // Always re-encode video downloads through trimMedia (no time args) so the output has
        // -g 30 keyframes. YouTube sources can have I-frames 4-10s apart; hyperframes' chrome
        // rasterizer needs ~1s intervals or segment renders fail with "sparse keyframes".
        outFile = await trimMedia(rawFile, mediaId, undefined, undefined);
      } else {
        const finalPath = cachePath(mediaId, extname(rawFile) || ".mp4");
        if (rawFile !== finalPath) {
          await rename(rawFile, finalPath);
          outFile = finalPath;
        } else {
          outFile = rawFile;
        }
      }

      const info = await probeInfo(outFile);
      const meta: MediaMeta = {
        media_id: mediaId,
        filename: basename(outFile),
        path: outFile,
        url,
        start: start ?? null,
        end: end ?? null,
        duration: info.duration,
        width: info.width,
        height: info.height,
        codec: info.codec,
        fps: info.fps,
        hasAudio: info.hasAudio,
        size: info.size,
      };
      await saveMeta(mediaId, meta);
      return meta;
    });
  });
}

// Fetches a url directly into the cache under a caller-given media_id, instead of a hash
// derived from the content: this is how a media_id referenced by a stored composition
// recipe resolves back to the SAME id it was rendered with, once the recipe's media map
// supplies a durable url for it (see compose.ts's ensureMedia).
export async function fetchMediaToId(mediaId: string, url: string): Promise<MediaMeta> {
  await assertSafeUrl(url);
  return withLock(mediaId, async () => {
    const cached = await getCached(mediaId);
    if (cached) return cached;

    await mkdir(config.mediaCacheDir, { recursive: true });
    const ext = extname(url.split("?")[0] ?? "").toLowerCase() || ".bin";
    const filePath = cachePath(mediaId, ext);
    await run("curl", ["-sL", "--max-redirs", "5", "-o", filePath, "--max-time", "300", url]);

    const fileStat = await stat(filePath).catch(() => null);
    if (!fileStat || fileStat.size < MIN_VALID_BYTES) {
      await unlinkIfExists(filePath);
      throw new Error(`Fetching media "${mediaId}" produced an empty file from ${url}`);
    }

    const info = await probeInfo(filePath);
    const meta: MediaMeta = {
      media_id: mediaId,
      filename: basename(filePath),
      path: filePath,
      url,
      start: null,
      end: null,
      duration: info.duration,
      width: info.width,
      height: info.height,
      codec: info.codec,
      fps: info.fps,
      hasAudio: info.hasAudio,
      size: info.size,
    };
    await saveMeta(mediaId, meta);
    return meta;
  });
}

export async function writeMediaFromBuffer(params: {
  idSeed: string;
  buffer: Buffer;
  ext: string;
  sourceUrl: string;
}): Promise<MediaMeta> {
  const { idSeed, buffer, ext, sourceUrl } = params;
  await mkdir(config.mediaCacheDir, { recursive: true });
  const mediaId = mediaIdFor(idSeed);
  const filename = `${mediaId}${ext}`;
  const filePath = join(config.mediaCacheDir, filename);
  await writeFile(filePath, buffer);
  const info = await probeInfo(filePath);
  const meta: MediaMeta = {
    media_id: mediaId,
    filename,
    path: filePath,
    url: sourceUrl,
    start: null,
    end: null,
    duration: info.duration,
    width: info.width,
    height: info.height,
    codec: info.codec,
    fps: info.fps,
    hasAudio: info.hasAudio,
    size: info.size,
  };
  await saveMeta(mediaId, meta);
  return meta;
}

export async function linkMediaToWorkdir(mediaId: string, workdir: string): Promise<string> {
  const meta = await loadMeta(mediaId);
  if (!meta) {
    const cached = (await listCachedMedia().catch(() => [])).slice(0, 12).map((m) => m.media_id);
    const hint = cached.length
      ? ` Cached media_ids you CAN reference (top ${cached.length}): ${cached.join(", ")}. Did you call video_download_media for the URL you meant to use? video_get_info and video_search_youtube don't download — they just inspect.`
      : " The cache is empty — call video_download_media first to get a media_id, then reference it here.";
    throw new Error(`Media ${mediaId} not found in cache.${hint}`);
  }

  const assetsDir = join(workdir, "assets");
  await mkdir(assetsDir, { recursive: true });
  const workPath = join(assetsDir, meta.filename);

  try {
    await symlink(meta.path, workPath);
  } catch (error) {
    if (!isErrnoException(error)) throw error;
    if (error.code === "EEXIST") {
      // already linked from a prior segment in the same job
    } else if (error.code === "EPERM" || error.code === "EXDEV") {
      await copyFile(meta.path, workPath);
    } else {
      throw error;
    }
  }
  return `assets/${meta.filename}`;
}

export async function listCachedMedia(): Promise<MediaSummary[]> {
  await mkdir(config.mediaCacheDir, { recursive: true });
  const files = await readdir(config.mediaCacheDir);
  const items: MediaSummary[] = [];
  for (const name of files) {
    if (!name.endsWith(".meta.json")) continue;
    const raw = await readFile(join(config.mediaCacheDir, name), "utf-8");
    const meta = JSON.parse(raw) as MediaMeta;
    items.push({
      media_id: meta.media_id,
      url: meta.url,
      filename: meta.filename,
      duration: meta.duration,
      width: meta.width,
      height: meta.height,
      size: meta.size,
      start: meta.start,
      end: meta.end,
    });
  }
  return items;
}

export async function removeCachedMedia(mediaId: string): Promise<{ removed: string }> {
  const meta = await loadMeta(mediaId);
  if (!meta) throw new Error(`Media ${mediaId} not found in cache`);
  await unlinkIfExists(meta.path);
  await unlinkIfExists(metaPath(mediaId));
  return { removed: mediaId };
}
