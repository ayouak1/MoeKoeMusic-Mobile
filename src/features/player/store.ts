import {
  AudioModule,
  createAudioPlayer,
  setAudioModeAsync,
  type AudioLockScreenOptions,
  type AudioMetadata,
  type AudioPlayer,
  type AudioStatus,
} from 'expo-audio';
import { useSyncExternalStore } from 'react';
import { Platform } from 'react-native';

import { refreshVipSilently } from '@/features/account/vip-api';
import { getSettingsSnapshot, settingsActions, type AudioEffectMode, type AudioQuality } from '@/features/settings/store';
import { formatApiError } from '@/lib/api-parse';
import { sizedImage } from '@/lib/format';

import { offlineCacheActions } from './cache-store';

import { playHistoryActions } from './history-store';
import { loadLyricLines } from './lyrics';
import { resolveSongSource } from './song-url';
import {
  cancelOtherStreamPrefetches,
  getStreamCachedUri,
  invalidateStreamCache,
  isRemoteHttpUri,
  prefetchStreamCache,
  setProtectedStreamUri,
} from './stream-cache';
import type { LyricLine, LyricsStatus, PlayMode, PlayerTrack } from './types';

export type PlayerState = {
  queue: PlayerTrack[];
  index: number;
  track: PlayerTrack | null;
  playing: boolean;
  buffering: boolean;
  loading: boolean;
  mode: PlayMode;
  error: string;
  lyrics: LyricLine[];
  lyricsStatus: LyricsStatus;
  activeQuality: AudioQuality;
  fromCache: boolean;
  playbackRate: number;
  sleepTimerEndAt: number | null;
  sleepMinutesLeft: number | null;
  sleepAfterCurrentTrack: boolean;
};

export type ProgressState = {
  positionMs: number;
  durationMs: number;
};

const INITIAL_PLAYER_STATE: PlayerState = {
  queue: [],
  index: -1,
  track: null,
  playing: false,
  buffering: false,
  loading: false,
  mode: 'sequence',
  error: '',
  lyrics: [],
  lyricsStatus: 'idle',
  activeQuality: '320',
  fromCache: false,
  playbackRate: 1,
  sleepTimerEndAt: null,
  sleepMinutesLeft: null,
  sleepAfterCurrentTrack: false,
};

const INITIAL_PROGRESS_STATE: ProgressState = {
  positionMs: 0,
  durationMs: 0,
};

function createStore<T extends object>(initial: T) {
  let state = initial;
  const listeners = new Set<() => void>();

  return {
    getState: () => state,
    getInitialState: () => initial,
    setState(partial: Partial<T>) {
      let changed = false;
      for (const key of Object.keys(partial) as (keyof T)[]) {
        if (!Object.is(state[key], partial[key])) {
          changed = true;
          break;
        }
      }

      if (!changed) {
        return;
      }

      state = { ...state, ...partial };
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const playerStore = createStore(INITIAL_PLAYER_STATE);
const progressStore = createStore(INITIAL_PROGRESS_STATE);

let audioPlayer: AudioPlayer | null = null;
let loadSequence = 0;
let seekSequence = 0;
let seekingActive = false;
let seekingHoldTimer: ReturnType<typeof setTimeout> | null = null;
let lastSeekAt = 0;
let desiredPlaying = false;
let activePlaybackUri = '';
let activeRemoteUri = '';
let activeTrackHash = '';
let activeTrackQuality: AudioQuality = '320';
let trialRecoveryAttemptedHash = '';
let failStreak = 0;
let advanceTimer: ReturnType<typeof setTimeout> | null = null;
// 每次“建立新队列”都会自增；后台补齐歌单剩余曲目时靠它判断队列是否已被替换。
let queueGeneration = 0;
let sleepTimeout: ReturnType<typeof setTimeout> | null = null;
let sleepTickInterval: ReturnType<typeof setInterval> | null = null;
const playNextHashes = new Set<string>();
let lastProgressPositionMs = 0;
let lastProgressAt = 0;
let stallRecoveryCount = 0;
let stallRecoveryInFlight = false;

function resetStallWatchdog(positionMs = 0) {
  lastProgressPositionMs = positionMs;
  lastProgressAt = Date.now();
  stallRecoveryCount = 0;
  stallRecoveryInFlight = false;
}

async function recoverStalledIosPlayback(expectedLoadSeq: number, resumePosMs: number) {
  if (stallRecoveryInFlight || expectedLoadSeq !== loadSequence) {
    return;
  }
  const player = audioPlayer;
  const track = playerStore.getState().track;
  if (!player || !track || activeTrackHash !== track.hash) {
    return;
  }

  stallRecoveryInFlight = true;
  stallRecoveryCount += 1;
  try {
    const localUri =
      isRemoteHttpUri(activePlaybackUri) && activeRemoteUri
        ? getStreamCachedUri(activeTrackHash, activeTrackQuality, activeRemoteUri)
        : null;

    if (localUri && isRemoteHttpUri(activePlaybackUri)) {
      setProtectedStreamUri(localUri);
      player.pause();
      player.replace({ uri: localUri });
      activePlaybackUri = localUri;
      const currentRate = playerStore.getState().playbackRate;
      if (currentRate !== 1) {
        player.setPlaybackRate(currentRate);
      }
      lastSeekAt = Date.now();
      await player.seekTo(Math.max(0, resumePosMs) / 1000);
      lastSeekAt = Date.now();
    } else {
      lastSeekAt = Date.now();
      await player.seekTo(Math.max(0, resumePosMs) / 1000);
      lastSeekAt = Date.now();
    }

    if (expectedLoadSeq === loadSequence && audioPlayer === player && desiredPlaying && !player.playing) {
      player.play();
    }
    lastProgressAt = Date.now();
  } catch {
    // 忽略瞬时恢复异常，保留下一次状态回调机会
  } finally {
    stallRecoveryInFlight = false;
  }
}

// expo-audio 单 player 的锁屏/通知栏没有上一首/下一首命令(原生侧明确移除),
// 只有 播放暂停+进度条+±10 秒;切歌按钮需迁移原生队列(AudioPlaylist),暂不做。
const LOCK_SCREEN_OPTIONS: AudioLockScreenOptions = {
  showSeekForward: true,
  showSeekBackward: true,
};

function lockScreenMetadataFor(track: PlayerTrack): AudioMetadata {
  return {
    title: track.title,
    artist: track.artist,
    albumTitle: track.album,
    artworkUrl: sizedImage(track.coverUrl, 480) ?? undefined,
  };
}

function applyNativeAudioEffect(mode: AudioEffectMode, player?: AudioPlayer | null) {
  try {
    const mod = AudioModule as unknown as { setAudioEffectMode?: (m: string) => void };
    mod?.setAudioEffectMode?.(mode);
    const target = player ?? audioPlayer;
    if (
      Platform.OS === "ios" &&
      target &&
      typeof (target as unknown as { setAudioSamplingEnabled?: (v: boolean) => void }).setAudioSamplingEnabled === "function"
    ) {
      (target as unknown as { setAudioSamplingEnabled: (v: boolean) => void }).setAudioSamplingEnabled(
        mode !== "off"
      );
    }
  } catch {
    // 非 iOS 或未打补丁环境静默忽略
  }
}

function ensureAudioPlayer(): AudioPlayer {
  if (audioPlayer) {
    return audioPlayer;
  }

  audioPlayer = createAudioPlayer(null, {
    updateInterval: 500,
    keepAudioSessionActive: true,
  });
  audioPlayer.addListener('playbackStatusUpdate', handlePlaybackStatus);
  applyNativeAudioEffect(getSettingsSnapshot().audioEffect, audioPlayer);
  void setAudioModeAsync({
    playsInSilentMode: true,
    shouldPlayInBackground: true,
    interruptionMode: getSettingsSnapshot().mixWithOthers ? 'mixWithOthers' : 'doNotMix',
  });

  return audioPlayer;
}

function handlePlaybackStatus(status: AudioStatus) {
  const current = progressStore.getState();
  const nextPositionMs = seekingActive
    ? current.positionMs
    : Math.max(0, Math.round(status.currentTime * 1000));
  progressStore.setState({
    positionMs: nextPositionMs,
    durationMs: status.duration > 0 ? Math.round(status.duration * 1000) : current.durationMs,
  });

  if (!seekingActive) {
    if (status.playing || status.timeControlStatus === 'waitingToPlayAtSpecifiedRate') {
      desiredPlaying = true;
    } else if (
      Platform.OS === 'ios'
        ? status.timeControlStatus === 'paused'
        : !status.isBuffering
    ) {
      desiredPlaying = false;
    }
  }

  const state = playerStore.getState();
  const playing = seekingActive ? desiredPlaying : status.playing;
  const buffering = seekingActive ? state.buffering : status.isBuffering && !status.playing;
  if (state.playing !== playing || state.buffering !== buffering) {
    playerStore.setState({ playing, buffering });
  }

  if (Platform.OS === 'ios') {
    const now = Date.now();
    if (!desiredPlaying || seekingActive || state.loading || status.didJustFinish) {
      lastProgressPositionMs = nextPositionMs;
      lastProgressAt = now;
    } else if (Math.abs(nextPositionMs - lastProgressPositionMs) >= 250) {
      lastProgressPositionMs = nextPositionMs;
      lastProgressAt = now;
    } else if (
      !stallRecoveryInFlight &&
      stallRecoveryCount < 2 &&
      lastProgressAt > 0 &&
      now - lastProgressAt >= 4500 &&
      now - lastSeekAt >= 4500
    ) {
      lastProgressAt = now;
      void recoverStalledIosPlayback(loadSequence, nextPositionMs);
    }
  }

  if (status.didJustFinish && !seekingActive && Date.now() - lastSeekAt > 2000) {
    const activeTrack = state.track;
    const expectedDurationMs = activeTrack?.durationMs ?? 0;
    if (
      activeTrack &&
      activeTrack.source !== 'cloud' &&
      trialRecoveryAttemptedHash !== activeTrack.hash &&
      expectedDurationMs > 95_000 &&
      status.duration > 15 &&
      status.duration < 75
    ) {
      trialRecoveryAttemptedHash = activeTrack.hash;
      const resumePositionMs = Math.max(0, Math.round(status.currentTime * 1000 - 400));
      void recoverTrialPlayback(activeTrack, resumePositionMs);
      return;
    }
    handleTrackFinished();
  }
}

async function recoverTrialPlayback(track: PlayerTrack, resumePositionMs: number) {
  const sequence = loadSequence;
  try {
    const renewed = await refreshVipSilently(true);
    if (!renewed || sequence !== loadSequence || playerStore.getState().track?.hash !== track.hash) {
      if (sequence === loadSequence && playerStore.getState().track?.hash === track.hash) {
        handleTrackFinished();
      }
      return;
    }

    if (activeRemoteUri) {
      invalidateStreamCache(track.hash, activeTrackQuality, activeRemoteUri);
    }
    const preferredQuality = getSettingsSnapshot().preferredQuality;
    const source = await resolveSongSource(track, preferredQuality, { ignoreCache: true });
    if (sequence !== loadSequence || playerStore.getState().track?.hash !== track.hash) {
      return;
    }

    const isRemote = isRemoteHttpUri(source.uri);
    activePlaybackUri = source.uri;
    activeRemoteUri = isRemote ? source.uri : '';
    activeTrackQuality = source.quality;
    setProtectedStreamUri(source.uri);
    if (Platform.OS === 'ios' && isRemote) {
      void prefetchStreamCache(track.hash, source.quality, source.uri);
    }

    desiredPlaying = true;
    lastSeekAt = Date.now();
    const player = ensureAudioPlayer();
    player.replace({ uri: source.uri });
    const currentRate = playerStore.getState().playbackRate;
    if (currentRate !== 1) {
      player.setPlaybackRate(currentRate);
    }
    await player.seekTo(resumePositionMs / 1000).catch(() => undefined);
    if (sequence !== loadSequence || playerStore.getState().track?.hash !== track.hash) {
      return;
    }
    player.play();
    playerStore.setState({
      activeQuality: source.quality,
      fromCache: Boolean(source.fromCache),
    });
    if (source.durationMs > 0) {
      progressStore.setState({ durationMs: source.durationMs });
    }
  } catch {
    if (sequence === loadSequence && playerStore.getState().track?.hash === track.hash) {
      handleTrackFinished();
    }
  }
}

function handleTrackFinished() {
  const { mode, queue, sleepAfterCurrentTrack } = playerStore.getState();

  if (sleepAfterCurrentTrack) {
    desiredPlaying = false;
    const player = ensureAudioPlayer();
    player.pause();
    void player.seekTo(0);
    progressStore.setState({ positionMs: 0 });
    playerStore.setState({ playing: false, sleepAfterCurrentTrack: false });
    return;
  }

  if (mode === 'none') {
    const { index } = playerStore.getState();
    const nextTrack = index >= 0 ? queue[index + 1] : undefined;
    if (nextTrack && playNextHashes.has(nextTrack.hash)) {
      playNextHashes.delete(nextTrack.hash);
      void loadTrackAt(index + 1);
      return;
    }

    desiredPlaying = false;
    const player = ensureAudioPlayer();
    player.pause();
    void player.seekTo(0);
    progressStore.setState({ positionMs: 0 });
    playerStore.setState({ playing: false });
    return;
  }

  if (mode === 'single' || queue.length <= 1) {
    desiredPlaying = true;
    lastSeekAt = Date.now();
    const expectedLoadSeq = loadSequence;
    const player = ensureAudioPlayer();
    void player.seekTo(0).then(() => {
      if (expectedLoadSeq === loadSequence && audioPlayer === player && desiredPlaying) {
        player.play();
      }
    });
    return;
  }

  void skip(1, true);
}

function pickNextIndex(step: 1 | -1, auto: boolean): number {
  const { queue, index, mode } = playerStore.getState();
  if (!queue.length) {
    return -1;
  }

  if (mode === 'shuffle' && queue.length > 1 && (auto || step === 1)) {
    let candidate = index;
    while (candidate === index) {
      candidate = Math.floor(Math.random() * queue.length);
    }
    return candidate;
  }

  return (index + step + queue.length) % queue.length;
}

async function loadTrackAt(index: number, options?: { autoplay?: boolean }) {
  const { queue } = playerStore.getState();
  const track = queue[index];
  if (!track) {
    return;
  }

  if (advanceTimer) {
    clearTimeout(advanceTimer);
    advanceTimer = null;
  }

  playNextHashes.delete(track.hash);
  trialRecoveryAttemptedHash = '';
  const sequence = ++loadSequence;
  seekSequence += 1;
  seekingActive = false;
  resetStallWatchdog(0);
  if (seekingHoldTimer) {
    clearTimeout(seekingHoldTimer);
    seekingHoldTimer = null;
  }
  playerStore.setState({
    index,
    track,
    loading: true,
    error: '',
    lyrics: [],
    lyricsStatus: 'idle',
  });
  progressStore.setState({ positionMs: 0, durationMs: track.durationMs ?? 0 });

  try {
    const preferredQuality = getSettingsSnapshot().preferredQuality;
    const source = await resolveSongSource(track, preferredQuality);
    if (sequence !== loadSequence) {
      return;
    }

    seekingActive = false;
    if (seekingHoldTimer) {
      clearTimeout(seekingHoldTimer);
      seekingHoldTimer = null;
    }

    let playbackUri = source.uri;
    const isRemote = isRemoteHttpUri(source.uri);
    if (Platform.OS === 'ios') {
      cancelOtherStreamPrefetches(track.hash, source.quality, source.uri);
    }
    if (Platform.OS === 'ios' && isRemote) {
      const cachedStreamUri = getStreamCachedUri(track.hash, source.quality, source.uri);
      if (cachedStreamUri) {
        playbackUri = cachedStreamUri;
      } else {
        // 边播边静默缓存完整文件到本地，首次拖动即可无缝切换本地文件精准 seek
        void prefetchStreamCache(track.hash, source.quality, source.uri);
      }
    }

    activePlaybackUri = playbackUri;
    activeRemoteUri = isRemote ? source.uri : '';
    activeTrackHash = track.hash;
    activeTrackQuality = source.quality;
    setProtectedStreamUri(playbackUri);

    const autoplay = options?.autoplay !== false;
    desiredPlaying = autoplay;

    const player = ensureAudioPlayer();
    if (!autoplay) {
      player.pause();
    }
    player.replace({ uri: playbackUri });
    const currentRate = playerStore.getState().playbackRate;
    if (currentRate !== 1) {
      player.setPlaybackRate(currentRate);
    }
    // 每次换曲重新激活即可同步刷新锁屏元数据;Android 侧同时启动前台服务,
    // 保证息屏后台连续播放不受系统 3 分钟限制。
    player.setActiveForLockScreen(true, lockScreenMetadataFor(track), LOCK_SCREEN_OPTIONS);
    if (autoplay) {
      player.play();
    }

    failStreak = 0;
    playHistoryActions.record(track);
    playerStore.setState({
      loading: false,
      activeQuality: source.quality,
      fromCache: Boolean(source.fromCache),
    });
    if (source.durationMs > 0) {
      progressStore.setState({ durationMs: source.durationMs });
    }

  } catch (error) {
    if (sequence !== loadSequence) {
      return;
    }

    failStreak += 1;
    playerStore.setState({
      loading: false,
      playing: false,
      buffering: false,
      lyricsStatus: 'empty',
      error: formatApiError(error) || '播放失败，请稍后重试',
    });

    const { queue: currentQueue } = playerStore.getState();
    const maxStreak = Math.min(currentQueue.length, 6);
    if (currentQueue.length > 1 && failStreak < maxStreak) {
      advanceTimer = setTimeout(() => {
        advanceTimer = null;
        void skip(1, true);
      }, 1400);
    }
  }
}

async function loadLyricsFor(track: PlayerTrack, sequence: number) {
  try {
    const lines = await loadLyricLines(track);
    if (sequence !== loadSequence) {
      return;
    }

    playerStore.setState({
      lyrics: lines,
      lyricsStatus: lines.length ? 'ready' : 'empty',
    });
  } catch {
    if (sequence === loadSequence) {
      playerStore.setState({ lyrics: [], lyricsStatus: 'error' });
    }
  }
}

async function skip(step: 1 | -1, auto = false) {
  const nextIndex = pickNextIndex(step, auto);
  if (nextIndex < 0) {
    return;
  }

  await loadTrackAt(nextIndex);
}

/** 当前队列的 generation 是否仍是 expected（供后台补齐判断队列是否已被替换/清空）。 */
export function isCurrentQueueGeneration(expected: number): boolean {
  return expected === queueGeneration;
}

export const playerActions = {
  async loadLyrics() {
    const { track, lyricsStatus } = playerStore.getState();
    if (!track || (lyricsStatus !== 'idle' && lyricsStatus !== 'error')) {
      return;
    }

    const sequence = loadSequence;
    playerStore.setState({ lyricsStatus: 'loading' });
    await loadLyricsFor(track, sequence);
  },

  /**
   * 用一批曲目建立新队列并从 startIndex 开始播放。
   * 返回本次队列的 generation，供 appendTracks 后台补齐时校验队列未被替换；
   * 无可播曲目时返回 null。
   */
  async playTracks(tracks: PlayerTrack[], startIndex = 0): Promise<number | null> {
    playNextHashes.clear();
    const playable = tracks.filter((track) => track.hash);
    if (!playable.length) {
      return null;
    }

    const targetHash = tracks[startIndex]?.hash;
    const index = Math.max(
      0,
      playable.findIndex((track) => track.hash === targetHash)
    );

    failStreak = 0;
    const generation = ++queueGeneration;
    playerStore.setState({ queue: playable });
    await loadTrackAt(index);
    return generation;
  },

  /**
   * 把后续分页的曲目追加到当前队列末尾（按 hash 去重）。
   * generation 与当前队列不一致（队列已被替换/清空）时不追加并返回 false。
   */
  appendTracks(tracks: PlayerTrack[], generation: number): boolean {
    if (generation !== queueGeneration) {
      return false;
    }

    const { queue } = playerStore.getState();
    if (!queue.length) {
      return false;
    }

    const seen = new Set(queue.map((track) => track.hash));
    const fresh = tracks.filter((track) => track.hash && !seen.has(track.hash));
    if (fresh.length) {
      playerStore.setState({ queue: [...queue, ...fresh] });
    }

    return true;
  },

  async playTrackNow(track: PlayerTrack) {
    if (!track.hash) {
      return;
    }

    const { queue, index } = playerStore.getState();
    const existing = queue.findIndex((item) => item.hash === track.hash);
    if (existing >= 0) {
      await loadTrackAt(existing);
      return;
    }

    // 插播只是把歌插到当前曲目之后，不改变队列归属：
    // 歌单的后台补齐继续追加到队尾，顺序仍与歌单一致。
    const nextQueue = [...queue];
    nextQueue.splice(index + 1, 0, track);
    failStreak = 0;
    playerStore.setState({ queue: nextQueue });
    await loadTrackAt(index + 1);
  },

  pause() {
    if (!playerStore.getState().track) {
      return;
    }
    desiredPlaying = false;
    playerStore.setState({ playing: false });
    audioPlayer?.pause();
  },

  toggle() {
    const { track, playing, loading, error } = playerStore.getState();
    if (!track || loading) {
      return;
    }

    if (error) {
      void loadTrackAt(playerStore.getState().index);
      return;
    }

    const player = ensureAudioPlayer();
    const shouldPause = seekingActive ? desiredPlaying : playing;
    if (shouldPause) {
      desiredPlaying = false;
      playerStore.setState({ playing: false });
      player.pause();
      return;
    }

    desiredPlaying = true;
    if (seekingActive) {
      playerStore.setState({ playing: true });
      return;
    }

    const { positionMs, durationMs } = progressStore.getState();
    if (durationMs > 0 && positionMs >= durationMs - 300) {
      lastSeekAt = Date.now();
      const expectedLoadSeq = loadSequence;
      void player.seekTo(0).then(() => {
        if (expectedLoadSeq === loadSequence && audioPlayer === player && desiredPlaying) {
          player.play();
        }
      });
      return;
    }
    player.play();
  },

  next() {
    void skip(1);
  },

  previous() {
    void skip(-1);
  },

  async seekToMs(positionMs: number) {
    const { track, playing } = playerStore.getState();
    if (!track || !audioPlayer) {
      return;
    }

    const player = audioPlayer;
    const expectedLoadSeq = loadSequence;
    if (!seekingActive) {
      desiredPlaying = desiredPlaying || playing || player.playing;
    }
    const { durationMs } = progressStore.getState();
    const maxSeekMs = durationMs > 500 ? durationMs - 400 : durationMs;
    const clamped = Math.max(0, durationMs > 0 ? Math.min(positionMs, maxSeekMs) : positionMs);
    const seq = ++seekSequence;
    lastSeekAt = Date.now();

    seekingActive = true;
    if (seekingHoldTimer) {
      clearTimeout(seekingHoldTimer);
    }
    seekingHoldTimer = setTimeout(() => {
      if (seq === seekSequence) {
        seekingActive = false;
        playerStore.setState({ buffering: false });
      }
    }, 15000);

    progressStore.setState({ positionMs: clamped });

    try {
      let swappedToLocal = false;

      // iOS 上直接对远程 HTTP MP3/FLAC seek 容易出现进度走动但静音或回弹问题；
      // 首次拖动时切换到本地缓存文件再精准 seek，后续拖动全部走本地 0 延迟 seek。
      if (
        Platform.OS === 'ios' &&
        isRemoteHttpUri(activePlaybackUri) &&
        activeRemoteUri &&
        activeTrackHash === track.hash
      ) {
        let localUri = getStreamCachedUri(activeTrackHash, activeTrackQuality, activeRemoteUri);
        if (!localUri) {
          playerStore.setState({ buffering: true });
          const timeoutPromise = new Promise<null>((resolve) => {
            setTimeout(() => resolve(null), 12000);
          });
          localUri = await Promise.race([
            prefetchStreamCache(activeTrackHash, activeTrackQuality, activeRemoteUri),
            timeoutPromise,
          ]);
        }

        if (seq !== seekSequence || expectedLoadSeq !== loadSequence || audioPlayer !== player) {
          return;
        }

        if (localUri && isRemoteHttpUri(activePlaybackUri)) {
          // 先暂停再 replace，避免原生 replaceCurrentSource 自动从 0:00 闪播一声
          setProtectedStreamUri(localUri);
          player.pause();
          player.replace({ uri: localUri });
          activePlaybackUri = localUri;
          swappedToLocal = true;
          const currentRate = playerStore.getState().playbackRate;
          if (currentRate !== 1) {
            player.setPlaybackRate(currentRate);
          }
        }
      }

      lastSeekAt = Date.now();
      await player.seekTo(clamped / 1000);
      lastSeekAt = Date.now();
      if (seq !== seekSequence || expectedLoadSeq !== loadSequence || audioPlayer !== player) {
        return;
      }

      // 若本地流缓存损坏导致 AVPlayer 未能就绪，立即删除坏缓存并回退到远程流继续播放
      if (swappedToLocal && !player.isLoaded && activeRemoteUri && activeTrackHash === track.hash) {
        invalidateStreamCache(activeTrackHash, activeTrackQuality, activeRemoteUri);
        activePlaybackUri = activeRemoteUri;
        setProtectedStreamUri('');
        player.pause();
        player.replace({ uri: activeRemoteUri });
        const currentRate = playerStore.getState().playbackRate;
        if (currentRate !== 1) {
          player.setPlaybackRate(currentRate);
        }
        lastSeekAt = Date.now();
        await player.seekTo(clamped / 1000);
        lastSeekAt = Date.now();
        if (seq !== seekSequence || expectedLoadSeq !== loadSequence || audioPlayer !== player) {
          return;
        }
      }

      if (desiredPlaying) {
        if (!player.playing) {
          player.play();
        }
      } else if (player.playing) {
        player.pause();
      }
    } catch {
      // ignore seek errors during track transition
    } finally {
      if (seq === seekSequence) {
        seekingActive = false;
        if (expectedLoadSeq === loadSequence) {
          playerStore.setState({ buffering: false });
        }
        if (seekingHoldTimer) {
          clearTimeout(seekingHoldTimer);
          seekingHoldTimer = null;
        }
      }
    }
  },

  syncModeFromSettings() {
    const storedMode = getSettingsSnapshot().playMode;
    if (playerStore.getState().mode !== storedMode) {
      playerStore.setState({ mode: storedMode });
    }
  },

  setMode(mode: PlayMode) {
    playerStore.setState({ mode });
    settingsActions.setPlayMode(mode);
  },

  cycleMode() {
    const { mode } = playerStore.getState();
    const order: PlayMode[] = ['sequence', 'shuffle', 'single', 'none'];
    const next = order[(order.indexOf(mode) + 1) % order.length];
    playerStore.setState({ mode: next });
    settingsActions.setPlayMode(next);
    return next;
  },

  async jumpTo(index: number) {
    const { queue } = playerStore.getState();
    if (index < 0 || index >= queue.length) {
      return;
    }

    await loadTrackAt(index);
  },

  removeAt(index: number) {
    const { queue, index: currentIndex } = playerStore.getState();
    if (index < 0 || index >= queue.length) {
      return;
    }

    const removed = queue[index];
    if (removed) {
      playNextHashes.delete(removed.hash);
    }
    const nextQueue = queue.filter((_, itemIndex) => itemIndex !== index);

    if (!nextQueue.length) {
      playerActions.clearQueue();
      return;
    }

    if (index === currentIndex) {
      playerStore.setState({ queue: nextQueue });
      void loadTrackAt(Math.min(index, nextQueue.length - 1));
      return;
    }

    playerStore.setState({
      queue: nextQueue,
      index: index < currentIndex ? currentIndex - 1 : currentIndex,
    });
  },

  async switchQuality(quality: AudioQuality) {
    const { track, playing } = playerStore.getState();
    if (!track) {
      return;
    }
    const resumePosMs = progressStore.getState().positionMs;
    desiredPlaying = desiredPlaying || playing;
    const sequence = ++loadSequence;
    seekSequence += 1;
    seekingActive = false;
    if (seekingHoldTimer) {
      clearTimeout(seekingHoldTimer);
      seekingHoldTimer = null;
    }
    playerStore.setState({ loading: true, error: '' });
    try {
      const source = await resolveSongSource(track, quality, { ignoreCache: true });
      if (sequence !== loadSequence) {
        return;
      }
      let playbackUri = source.uri;
      const isRemote = isRemoteHttpUri(source.uri);
      if (Platform.OS === 'ios') {
        cancelOtherStreamPrefetches(track.hash, source.quality, source.uri);
      }
      if (Platform.OS === 'ios' && isRemote) {
        const cachedStreamUri = getStreamCachedUri(track.hash, source.quality, source.uri);
        if (cachedStreamUri) {
          playbackUri = cachedStreamUri;
        } else if (resumePosMs > 1000) {
          const timeoutPromise = new Promise<null>((resolve) => {
            setTimeout(() => resolve(null), 12000);
          });
          const downloaded = await Promise.race([
            prefetchStreamCache(track.hash, source.quality, source.uri),
            timeoutPromise,
          ]);
          if (sequence !== loadSequence) {
            return;
          }
          if (downloaded) {
            playbackUri = downloaded;
          }
        } else {
          void prefetchStreamCache(track.hash, source.quality, source.uri);
        }
      }

      const usedLocalStreamCache = isRemote && !isRemoteHttpUri(playbackUri);
      activePlaybackUri = playbackUri;
      activeRemoteUri = isRemote ? source.uri : '';
      activeTrackHash = track.hash;
      activeTrackQuality = source.quality;
      setProtectedStreamUri(playbackUri);

      const player = ensureAudioPlayer();
      if (resumePosMs > 1000 || !desiredPlaying) {
        player.pause();
      }
      player.replace({ uri: playbackUri });
      const currentRate = playerStore.getState().playbackRate;
      if (currentRate !== 1) {
        player.setPlaybackRate(currentRate);
      }
      if (resumePosMs > 1000) {
        lastSeekAt = Date.now();
        await player.seekTo(resumePosMs / 1000);
        lastSeekAt = Date.now();
        if (sequence !== loadSequence) {
          return;
        }
        if (usedLocalStreamCache && !player.isLoaded) {
          invalidateStreamCache(track.hash, source.quality, source.uri);
          activePlaybackUri = source.uri;
          setProtectedStreamUri('');
          player.pause();
          player.replace({ uri: source.uri });
          if (currentRate !== 1) {
            player.setPlaybackRate(currentRate);
          }
          lastSeekAt = Date.now();
          await player.seekTo(resumePosMs / 1000);
          lastSeekAt = Date.now();
          if (sequence !== loadSequence) {
            return;
          }
        }
      }
      if (desiredPlaying) {
        if (!player.playing) {
          player.play();
        }
      } else if (player.playing) {
        player.pause();
      }
      playerStore.setState({
        loading: false,
        activeQuality: source.quality,
        fromCache: false,
      });
    } catch (error) {
      if (sequence !== loadSequence) {
        return;
      }
      playerStore.setState({
        loading: false,
        error: error instanceof Error ? error.message : '音质切换失败',
      });
    }
  },

  setAudioEffect(mode: AudioEffectMode) {
    settingsActions.setAudioEffect(mode);
    applyNativeAudioEffect(mode);
  },

  setPlaybackRate(rate: number) {
    playerStore.setState({ playbackRate: rate });
    if (audioPlayer) {
      audioPlayer.setPlaybackRate(rate);
    }
  },

  setSleepTimer(minutes: number) {
    if (sleepTimeout) {
      clearTimeout(sleepTimeout);
      sleepTimeout = null;
    }
    if (sleepTickInterval) {
      clearInterval(sleepTickInterval);
      sleepTickInterval = null;
    }
    const endAt = Date.now() + minutes * 60 * 1000;
    playerStore.setState({
      sleepTimerEndAt: endAt,
      sleepMinutesLeft: minutes,
      sleepAfterCurrentTrack: false,
    });
    sleepTickInterval = setInterval(() => {
      const diff = endAt - Date.now();
      if (diff <= 0) {
        if (sleepTickInterval) {
          clearInterval(sleepTickInterval);
          sleepTickInterval = null;
        }
        return;
      }
      playerStore.setState({ sleepMinutesLeft: Math.max(1, Math.ceil(diff / 60000)) });
    }, 15000);
    sleepTimeout = setTimeout(() => {
      sleepTimeout = null;
      if (sleepTickInterval) {
        clearInterval(sleepTickInterval);
        sleepTickInterval = null;
      }
      audioPlayer?.pause();
      playerStore.setState({ sleepTimerEndAt: null, sleepMinutesLeft: null });
    }, minutes * 60 * 1000);
  },

  setSleepAfterCurrentTrack() {
    if (sleepTimeout) {
      clearTimeout(sleepTimeout);
      sleepTimeout = null;
    }
    if (sleepTickInterval) {
      clearInterval(sleepTickInterval);
      sleepTickInterval = null;
    }
    playerStore.setState({
      sleepTimerEndAt: null,
      sleepMinutesLeft: null,
      sleepAfterCurrentTrack: true,
    });
  },

  clearSleepTimer() {
    if (sleepTimeout) {
      clearTimeout(sleepTimeout);
      sleepTimeout = null;
    }
    if (sleepTickInterval) {
      clearInterval(sleepTickInterval);
      sleepTickInterval = null;
    }
    playerStore.setState({
      sleepTimerEndAt: null,
      sleepMinutesLeft: null,
      sleepAfterCurrentTrack: false,
    });
  },

  async cacheCurrentTrack(): Promise<boolean> {
    const { track, activeQuality } = playerStore.getState();
    if (!track) {
      return false;
    }
    const targetQuality = activeQuality || getSettingsSnapshot().preferredQuality;
    const source = await resolveSongSource(track, targetQuality, { ignoreCache: true });
    await offlineCacheActions.downloadTrack(track, source.uri, source.quality);
    return true;
  },

  playNext(track: PlayerTrack) {
    const { queue, index, track: currentTrack } = playerStore.getState();
    if (!currentTrack || !queue.length || index < 0) {
      void playerActions.playTracks([track], 0);
      return;
    }
    if (currentTrack.hash === track.hash) {
      return;
    }

    let nextIndex = index;
    const filtered: PlayerTrack[] = [];
    queue.forEach((item, idx) => {
      if (item.hash === track.hash) {
        if (idx < index) {
          nextIndex -= 1;
        }
        return;
      }
      filtered.push(item);
    });

    const insertPos = Math.min(filtered.length, Math.max(0, nextIndex) + 1);
    const nextQueue = [
      ...filtered.slice(0, insertPos),
      track,
      ...filtered.slice(insertPos),
    ];
    playNextHashes.add(track.hash);
    playerStore.setState({ queue: nextQueue, index: nextIndex });
  },

  clearQueue() {
    playNextHashes.clear();
    loadSequence += 1;
    seekSequence += 1;
    seekingActive = false;
    if (seekingHoldTimer) {
      clearTimeout(seekingHoldTimer);
      seekingHoldTimer = null;
    }
    desiredPlaying = false;
    activePlaybackUri = '';
    activeRemoteUri = '';
    activeTrackHash = '';
    setProtectedStreamUri('');
    cancelOtherStreamPrefetches();
    queueGeneration += 1;
    if (advanceTimer) {
      clearTimeout(advanceTimer);
      advanceTimer = null;
    }

    audioPlayer?.pause();
    audioPlayer?.clearLockScreenControls();
    playerStore.setState({
      ...INITIAL_PLAYER_STATE,
      mode: playerStore.getState().mode,
    });
    progressStore.setState(INITIAL_PROGRESS_STATE);
  },
};

export function usePlayer(): PlayerState {
  return useSyncExternalStore(
    playerStore.subscribe,
    playerStore.getState,
    playerStore.getInitialState
  );
}

/** 仅订阅“是否有曲目”这一布尔值，供布局类组件使用，避免高频重渲染。 */
export function useActiveTrackHash(): string | undefined {
  return useSyncExternalStore(
    playerStore.subscribe,
    () => playerStore.getState().track?.hash,
    () => undefined
  );
}

export function useHasTrack(): boolean {
  return useSyncExternalStore(
    playerStore.subscribe,
    () => Boolean(playerStore.getState().track),
    () => false
  );
}

export function usePlayerProgress(): ProgressState {
  return useSyncExternalStore(
    progressStore.subscribe,
    progressStore.getState,
    progressStore.getInitialState
  );
}

type ProgressSelection = string | number | boolean | null | undefined;

export function usePlayerProgressSelector<T extends ProgressSelection>(
  selector: (state: ProgressState) => T
): T {
  return useSyncExternalStore(
    progressStore.subscribe,
    () => selector(progressStore.getState()),
    () => selector(progressStore.getInitialState())
  );
}
