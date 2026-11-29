import { Directory, File, Paths } from 'expo-file-system';

import type { AudioQuality } from '@/features/settings/store';

const STREAM_CACHE_DIR = 'moekoe-stream-cache';
const MIN_VALID_AUDIO_BYTES = 16 * 1024;
const MAX_CACHE_FILES = 12;
const MAX_CACHE_BYTES = 180 * 1024 * 1024;

const inFlight = new Map<string, Promise<string | null>>();
const activeControllers = new Map<string, AbortController>();
const accessOrder = new Map<string, number>();
let protectedActiveFilename = '';

export function isRemoteHttpUri(uri: string | null | undefined): boolean {
  return typeof uri === 'string' && /^https?:\/\//i.test(uri);
}

function getCacheDir(): Directory {
  const dir = new Directory(Paths.cache, STREAM_CACHE_DIR);
  if (!dir.exists) {
    dir.create({ intermediates: true, idempotent: true });
  }
  return dir;
}

function inferExtension(quality: AudioQuality, remoteUri: string): string {
  const cleanPath = remoteUri.split(/[?#]/, 1)[0]?.toLowerCase() ?? '';
  if (cleanPath.endsWith('.mp3')) {
    return 'mp3';
  }
  if (cleanPath.endsWith('.m4a')) {
    return 'm4a';
  }
  if (cleanPath.endsWith('.aac')) {
    return 'aac';
  }
  if (cleanPath.endsWith('.flac')) {
    return 'flac';
  }
  return quality === 'flac' ? 'flac' : 'mp3';
}

function buildFilename(hash: string, quality: AudioQuality, remoteUri: string): string {
  const safeHash = hash.replace(/[^a-zA-Z0-9_-]/g, '_');
  const ext = inferExtension(quality, remoteUri);
  return `${safeHash}_${quality}.${ext}`;
}

function extractFilenameFromUri(uri: string | null | undefined): string {
  if (!uri || isRemoteHttpUri(uri)) {
    return '';
  }
  const clean = uri.split(/[?#]/, 1)[0] ?? '';
  return clean.split('/').pop() ?? '';
}

function readValidFileSize(file: File): number {
  if (!file.exists) {
    return 0;
  }
  try {
    if (typeof file.size === 'number' && file.size > 0) {
      return file.size;
    }
    const info = file.info();
    return typeof info.size === 'number' ? info.size : 0;
  } catch {
    return 0;
  }
}

/**
 * 标记当前播放器正在使用的本地流缓存 URI，避免 LRU 淘汰误删正在播放的文件。
 */
export function setProtectedStreamUri(uri: string | null | undefined): void {
  protectedActiveFilename = extractFilenameFromUri(uri);
}

/**
 * 取消除指定曲目之外所有正在进行的后台预缓存下载，防止快速切歌时并发下载占满带宽。
 */
export function cancelOtherStreamPrefetches(
  keepHash?: string,
  keepQuality?: AudioQuality,
  keepRemoteUri?: string
): void {
  const keepFilename =
    keepHash && keepQuality && keepRemoteUri && isRemoteHttpUri(keepRemoteUri)
      ? buildFilename(keepHash, keepQuality, keepRemoteUri)
      : '';

  for (const [filename, controller] of activeControllers.entries()) {
    if (filename === keepFilename) {
      continue;
    }
    activeControllers.delete(filename);
    try {
      controller.abort();
    } catch {
      // ignore abort errors
    }
  }
}

/**
 * 删除损坏或加载失败的流缓存条目，确保播放器可以安全回退或重新下载。
 */
export function invalidateStreamCache(
  hash: string,
  quality: AudioQuality,
  remoteUri: string
): void {
  if (!hash || !isRemoteHttpUri(remoteUri)) {
    return;
  }
  try {
    const filename = buildFilename(hash, quality, remoteUri);
    const controller = activeControllers.get(filename);
    if (controller) {
      activeControllers.delete(filename);
      try {
        controller.abort();
      } catch {
        // ignore
      }
    }
    accessOrder.delete(filename);
    if (protectedActiveFilename === filename) {
      protectedActiveFilename = '';
    }
    const file = new File(getCacheDir(), filename);
    if (file.exists) {
      file.delete();
    }
  } catch {
    // ignore filesystem errors
  }
}

function pruneStreamCache(protectedFilename: string): void {
  try {
    const dir = getCacheDir();
    const entries: { file: File; name: string; size: number; touchedAt: number }[] = [];

    for (const item of dir.list()) {
      if (!(item instanceof File)) {
        continue;
      }
      const name = item.uri.split('/').pop() ?? '';
      if (!name) {
        continue;
      }
      let size = 0;
      let mtime = 0;
      try {
        const info = item.info();
        size = typeof info.size === 'number' ? info.size : 0;
        mtime = typeof info.modificationTime === 'number' ? info.modificationTime : 0;
      } catch {
        // ignore unreadable entries
      }
      entries.push({
        file: item,
        name,
        size,
        touchedAt: accessOrder.get(name) ?? mtime,
      });
    }

    entries.sort((a, b) => a.touchedAt - b.touchedAt);

    let totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
    let remainingCount = entries.length;

    for (const entry of entries) {
      if (remainingCount <= MAX_CACHE_FILES && totalBytes <= MAX_CACHE_BYTES) {
        break;
      }
      if (
        entry.name === protectedFilename ||
        entry.name === protectedActiveFilename ||
        inFlight.has(entry.name)
      ) {
        continue;
      }
      try {
        entry.file.delete();
        accessOrder.delete(entry.name);
        totalBytes -= entry.size;
        remainingCount -= 1;
      } catch {
        // ignore deletion failure
      }
    }
  } catch {
    // cache pruning is best-effort
  }
}

/**
 * 同步检查某首歌曲是否已完整缓存在临时流缓存目录中。
 */
export function getStreamCachedUri(
  hash: string,
  quality: AudioQuality,
  remoteUri: string
): string | null {
  if (!hash || !isRemoteHttpUri(remoteUri)) {
    return null;
  }
  try {
    const filename = buildFilename(hash, quality, remoteUri);
    const file = new File(getCacheDir(), filename);
    const size = readValidFileSize(file);
    if (size >= MIN_VALID_AUDIO_BYTES) {
      accessOrder.set(filename, Date.now());
      return file.uri;
    }
    if (file.exists && !inFlight.has(filename)) {
      try {
        file.delete();
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore filesystem errors
  }
  return null;
}

/**
 * 后台将远程音频下载到临时缓存目录（同一文件并发去重，支持切歌时取消，失败静默返回 null）。
 * iOS 上 File.downloadFileAsync 会先写入临时文件，2xx 完成后才原子移动到位。
 */
export function prefetchStreamCache(
  hash: string,
  quality: AudioQuality,
  remoteUri: string
): Promise<string | null> {
  if (!hash || !isRemoteHttpUri(remoteUri)) {
    return Promise.resolve(null);
  }

  const existing = getStreamCachedUri(hash, quality, remoteUri);
  if (existing) {
    return Promise.resolve(existing);
  }

  const filename = buildFilename(hash, quality, remoteUri);
  const activeTask = inFlight.get(filename);
  if (activeTask) {
    return activeTask;
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  if (controller) {
    activeControllers.set(filename, controller);
  }

  let task: Promise<string | null> | null = null;
  task = (async (): Promise<string | null> => {
    try {
      const target = new File(getCacheDir(), filename);
      let downloaded: File;
      try {
        downloaded = await File.downloadFileAsync(remoteUri, target, {
          idempotent: true,
          ...(controller ? { signal: controller.signal } : {}),
        });
      } catch (err) {
        if (!controller || controller.signal.aborted) {
          throw err;
        }
        downloaded = await File.downloadFileAsync(remoteUri, target, { idempotent: true });
      }
      if (controller?.signal.aborted) {
        try {
          if (downloaded.exists) {
            downloaded.delete();
          }
        } catch {
          // ignore
        }
        return null;
      }
      const size = readValidFileSize(downloaded);
      if (size < MIN_VALID_AUDIO_BYTES) {
        try {
          if (downloaded.exists) {
            downloaded.delete();
          }
        } catch {
          // ignore
        }
        return null;
      }
      accessOrder.set(filename, Date.now());
      pruneStreamCache(filename);
      return downloaded.uri;
    } catch {
      return null;
    } finally {
      if (activeControllers.get(filename) === controller) {
        activeControllers.delete(filename);
      }
      if (inFlight.get(filename) === task) {
        inFlight.delete(filename);
      }
    }
  })();

  inFlight.set(filename, task);
  return task;
}
