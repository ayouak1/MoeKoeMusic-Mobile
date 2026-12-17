import fs from "node:fs";
import path from "node:path";

const iosDir = process.env.EXPO_AUDIO_IOS_DIR
  ? path.resolve(process.env.EXPO_AUDIO_IOS_DIR)
  : path.resolve("node_modules/expo-audio/ios");

if (!fs.existsSync(iosDir)) {
  console.log("[patch-ios-audio-fx] expo-audio/ios not found, skipping.");
  process.exit(0);
}

function mustReplace(content, target, replacement, label) {
  if (!content.includes(target)) {
    throw new Error(`[patch-ios-audio-fx] Target not found for: ${label}`);
  }
  return content.replace(target, replacement);
}

// 1. Patch AudioTapProcessor.h
const headerPath = path.join(iosDir, "AudioTapProcessor.h");
let header = fs.readFileSync(headerPath, "utf8");
if (!header.includes("setEffectMode:")) {
  header = mustReplace(
    header,
    "- (void)invalidate;",
    `- (void)invalidate;
+ (void)setEffectMode:(NSString *)mode;
+ (NSInteger)currentEffectMode;`,
    "AudioTapProcessor.h setEffectMode"
  );
  fs.writeFileSync(headerPath, header, "utf8");
  console.log("[patch-ios-audio-fx] Patched AudioTapProcessor.h");
}

// 2. Patch AudioTapProcessor.m with crisp Binaural HRTF 8D + 3D + LX-style Crisp Stereo + EQ + Live DSP
const implPath = path.join(iosDir, "AudioTapProcessor.m");
let impl = fs.readFileSync(implPath, "utf8");
if (!impl.includes("setEffectMode:")) {
  const dspImportsAndGlobals = `#import "AudioTapProcessor.h"
#import <AudioToolbox/AudioToolbox.h>
#import <os/lock.h>
#import <math.h>
#import <stdatomic.h>

typedef NS_ENUM(NSInteger, MoeKoeFxMode) {
  MoeKoeFxOff = 0,
  MoeKoeFx8D = 1,
  MoeKoeFx3D = 2,
  MoeKoeFxStereo = 3,
  MoeKoeFxBass = 4,
  MoeKoeFxVocal = 5,
  MoeKoeFxLive = 6,
};

static atomic_int g_moekoeFxMode = MoeKoeFxOff;

#define MOEK_REVERB_BUF_SIZE 16384
#define MOEK_ITD_BUF_SIZE 128
#define MOEK_FDN_BUF_SIZE 8192
#define MOEK_AP_BUF_SIZE 1024
#define MOEK_LA_SIZE 128
#define MOEK_LA_MASK (MOEK_LA_SIZE - 1)

typedef struct MoeKoeBiquad {
  float b0, b1, b2, a1, a2;
  float x1L, x2L, y1L, y2L;
  float x1R, x2R, y1R, y2R;
} MoeKoeBiquad;

static inline float mkClamp(float v) {
  if (!isfinite(v)) return 0.0f;
  if (v > 0.99f) return 0.99f;
  if (v < -0.99f) return -0.99f;
  return v;
}

static inline float mkSoftLimit(float v) {
  if (!isfinite(v)) return 0.0f;
  return tanhf(v * 0.90f);
}

static inline float mkUnityLimit(float v) {
  if (!isfinite(v)) return 0.0f;
  float a = fabsf(v);
  if (a <= 0.78f) return v;
  float excess = a - 0.78f;
  float limited = 0.78f + 0.20f * tanhf(excess / 0.20f);
  return v < 0.0f ? -limited : limited;
}

static inline void mkResetBiquadState(MoeKoeBiquad *bq) {
  bq->x1L = 0.0f; bq->x2L = 0.0f; bq->y1L = 0.0f; bq->y2L = 0.0f;
  bq->x1R = 0.0f; bq->x2R = 0.0f; bq->y1R = 0.0f; bq->y2R = 0.0f;
}

static inline float mkReadFracDelay(const float *buf, int writeIdx, float delaySamples) {
  if (delaySamples < 0.0f) delaySamples = 0.0f;
  if (delaySamples > (float)(MOEK_ITD_BUF_SIZE - 2)) delaySamples = (float)(MOEK_ITD_BUF_SIZE - 2);
  int d0 = (int)delaySamples;
  float frac = delaySamples - (float)d0;
  int idx0 = (writeIdx - d0 + MOEK_ITD_BUF_SIZE) & (MOEK_ITD_BUF_SIZE - 1);
  int idx1 = (writeIdx - d0 - 1 + MOEK_ITD_BUF_SIZE) & (MOEK_ITD_BUF_SIZE - 1);
  return buf[idx0] * (1.0f - frac) + buf[idx1] * frac;
}

static void mkSetupLowShelf(MoeKoeBiquad *bq, double sampleRate, double freq, double gainDb) {
  double A = pow(10.0, gainDb / 40.0);
  double w0 = 2.0 * M_PI * freq / sampleRate;
  double cosw0 = cos(w0);
  double sinw0 = sin(w0);
  double alpha = sinw0 / 2.0 * sqrt(2.0);
  double sqrtA2Alpha = 2.0 * sqrt(A) * alpha;
  double a0 = (A + 1.0) + (A - 1.0) * cosw0 + sqrtA2Alpha;
  bq->b0 = (float)((A * ((A + 1.0) - (A - 1.0) * cosw0 + sqrtA2Alpha)) / a0);
  bq->b1 = (float)((2.0 * A * ((A - 1.0) - (A + 1.0) * cosw0)) / a0);
  bq->b2 = (float)((A * ((A + 1.0) - (A - 1.0) * cosw0 - sqrtA2Alpha)) / a0);
  bq->a1 = (float)((-2.0 * ((A - 1.0) + (A + 1.0) * cosw0)) / a0);
  bq->a2 = (float)(((A + 1.0) + (A - 1.0) * cosw0 - sqrtA2Alpha) / a0);
}

static void mkSetupHighShelf(MoeKoeBiquad *bq, double sampleRate, double freq, double gainDb) {
  double A = pow(10.0, gainDb / 40.0);
  double w0 = 2.0 * M_PI * freq / sampleRate;
  double cosw0 = cos(w0);
  double sinw0 = sin(w0);
  double alpha = sinw0 / 2.0 * sqrt(2.0);
  double sqrtA2Alpha = 2.0 * sqrt(A) * alpha;
  double a0 = (A + 1.0) - (A - 1.0) * cosw0 + sqrtA2Alpha;
  bq->b0 = (float)((A * ((A + 1.0) + (A - 1.0) * cosw0 + sqrtA2Alpha)) / a0);
  bq->b1 = (float)((-2.0 * A * ((A - 1.0) + (A + 1.0) * cosw0)) / a0);
  bq->b2 = (float)((A * ((A + 1.0) + (A - 1.0) * cosw0 - sqrtA2Alpha)) / a0);
  bq->a1 = (float)((2.0 * ((A - 1.0) - (A + 1.0) * cosw0)) / a0);
  bq->a2 = (float)(((A + 1.0) - (A - 1.0) * cosw0 - sqrtA2Alpha) / a0);
}

static void mkSetupPeaking(MoeKoeBiquad *bq, double sampleRate, double freq, double q, double gainDb) {
  double A = pow(10.0, gainDb / 40.0);
  double w0 = 2.0 * M_PI * freq / sampleRate;
  double cosw0 = cos(w0);
  double sinw0 = sin(w0);
  double alpha = sinw0 / (2.0 * q);
  double a0 = 1.0 + alpha / A;
  bq->b0 = (float)((1.0 + alpha * A) / a0);
  bq->b1 = (float)((-2.0 * cosw0) / a0);
  bq->b2 = (float)((1.0 - alpha * A) / a0);
  bq->a1 = (float)((-2.0 * cosw0) / a0);
  bq->a2 = (float)((1.0 - alpha / A) / a0);
}

static inline void mkProcessBiquad(MoeKoeBiquad *bq, float *l, float *r) {
  float inL = isfinite(*l) ? *l : 0.0f;
  float outL = bq->b0 * inL + bq->b1 * bq->x1L + bq->b2 * bq->x2L - bq->a1 * bq->y1L - bq->a2 * bq->y2L;
  if (!isfinite(outL)) {
    mkResetBiquadState(bq);
    outL = inL;
  } else {
    bq->x2L = bq->x1L; bq->x1L = inL;
    bq->y2L = bq->y1L; bq->y1L = outL;
  }
  *l = outL;

  float inR = isfinite(*r) ? *r : 0.0f;
  float outR = bq->b0 * inR + bq->b1 * bq->x1R + bq->b2 * bq->x2R - bq->a1 * bq->y1R - bq->a2 * bq->y2R;
  if (!isfinite(outR)) {
    mkResetBiquadState(bq);
    outR = inR;
  } else {
    bq->x2R = bq->x1R; bq->x1R = inR;
    bq->y2R = bq->y1R; bq->y1R = outR;
  }
  *r = outR;
}`;

  impl = mustReplace(
    impl,
    `#import "AudioTapProcessor.h"
#import <AudioToolbox/AudioToolbox.h>
#import <os/lock.h>`,
    dspImportsAndGlobals,
    "AudioTapProcessor.m imports"
  );

  impl = mustReplace(
    impl,
    `typedef struct AVAudioTapProcessorContext {
  Boolean isNonInterleaved;
  Boolean supportedTapProcessingFormat;
  void *self;
  Boolean isValid;
} AVAudioTapProcessorContext;`,
    `typedef struct AVAudioTapProcessorContext {
  Boolean isNonInterleaved;
  Boolean supportedTapProcessingFormat;
  void *self;
  Boolean isValid;
  double sampleRate;
  double panPhase;
  float delayL[MOEK_REVERB_BUF_SIZE];
  float delayR[MOEK_REVERB_BUF_SIZE];
  int delayWriteIdx;
  float itdBufL[MOEK_ITD_BUF_SIZE];
  float itdBufR[MOEK_ITD_BUF_SIZE];
  int itdWriteIdx;
  float headShadowL;
  float headShadowR;
  float revHpPrevL;
  float revHpPrevR;
  float fdnBuf[4][MOEK_FDN_BUF_SIZE];
  int fdnIdx[4];
  float fdnLp[4];
  float apBufL[2][MOEK_AP_BUF_SIZE];
  float apBufR[2][MOEK_AP_BUF_SIZE];
  int apIdxL[2];
  int apIdxR[2];
  float laBufL[MOEK_LA_SIZE];
  float laBufR[MOEK_LA_SIZE];
  int laIdx;
  float laGain;
  MoeKoeBiquad bassShelf;
  MoeKoeBiquad vocalPeak;
  MoeKoeBiquad crispAir;
} AVAudioTapProcessorContext;`,
    "AudioTapProcessor.m context struct"
  );

  impl = mustReplace(
    impl,
    `- (instancetype)initWithPlayer:(AVPlayer *)player {`,
    `+ (void)setEffectMode:(NSString *)mode {
  MoeKoeFxMode next = MoeKoeFxOff;
  if ([mode isEqualToString:@"8d"]) next = MoeKoeFx8D;
  else if ([mode isEqualToString:@"3d"]) next = MoeKoeFx3D;
  else if ([mode isEqualToString:@"stereo"]) next = MoeKoeFxStereo;
  else if ([mode isEqualToString:@"bass"]) next = MoeKoeFxBass;
  else if ([mode isEqualToString:@"vocal"]) next = MoeKoeFxVocal;
  else if ([mode isEqualToString:@"live"]) next = MoeKoeFxLive;
  atomic_store(&g_moekoeFxMode, (int)next);
}

+ (NSInteger)currentEffectMode {
  return (NSInteger)atomic_load(&g_moekoeFxMode);
}

- (instancetype)initWithPlayer:(AVPlayer *)player {`,
    "AudioTapProcessor.m setEffectMode"
  );

  impl = mustReplace(
    impl,
    `  AVAssetTrack *track = _player.currentItem.tracks.firstObject.assetTrack;`,
    `  AVAssetTrack *track = nil;
  for (AVPlayerItemTrack *itemTrack in _player.currentItem.tracks) {
    if (itemTrack.assetTrack && [itemTrack.assetTrack.mediaType isEqualToString:AVMediaTypeAudio]) {
      track = itemTrack.assetTrack;
      break;
    }
  }
  if (!track) {
    track = [_player.currentItem.asset tracksWithMediaType:AVMediaTypeAudio].firstObject;
  }`,
    "AudioTapProcessor.m audio track filter"
  );

  impl = mustReplace(
    impl,
    `  OSStatus status = MTAudioProcessingTapGetSourceAudio(tap, numberFrames, bufferListInOut, flagsOut, NULL, numberFramesOut);
  if (status != noErr) {
    return;
  }`,
    `  OSStatus status = MTAudioProcessingTapGetSourceAudio(tap, numberFrames, bufferListInOut, flagsOut, NULL, numberFramesOut);
  if (status != noErr) {
    if (bufferListInOut) {
      for (UInt32 b = 0; b < bufferListInOut->mNumberBuffers; b++) {
        if (bufferListInOut->mBuffers[b].mData && bufferListInOut->mBuffers[b].mDataByteSize > 0) {
          memset(bufferListInOut->mBuffers[b].mData, 0, bufferListInOut->mBuffers[b].mDataByteSize);
        }
      }
    }
    if (numberFramesOut) {
      *numberFramesOut = 0;
    }
    return;
  }`,
    "AudioTapProcessor.m safe source error zeroing"
  );

  impl = mustReplace(
    impl,
    `  if (processingFormat->mFormatFlags & kAudioFormatFlagIsNonInterleaved) {
    context->isNonInterleaved = true;
  }
}`,
    `  if (processingFormat->mFormatFlags & kAudioFormatFlagIsNonInterleaved) {
    context->isNonInterleaved = true;
  }
  Boolean isFloat32 =
    (processingFormat->mFormatFlags & kAudioFormatFlagIsFloat) != 0 &&
    processingFormat->mBitsPerChannel == 32;
  context->supportedTapProcessingFormat = isFloat32;
  double sr = processingFormat->mSampleRate > 0 ? processingFormat->mSampleRate : 44100.0;
  context->sampleRate = sr;
  context->panPhase = 0.0;
  context->delayWriteIdx = 0;
  context->itdWriteIdx = 0;
  context->headShadowL = 0.0f;
  context->headShadowR = 0.0f;
  context->revHpPrevL = 0.0f;
  context->revHpPrevR = 0.0f;
  memset(context->laBufL, 0, sizeof(context->laBufL));
  memset(context->laBufR, 0, sizeof(context->laBufR));
  context->laIdx = 0;
  context->laGain = 1.0f;
  memset(context->fdnBuf, 0, sizeof(context->fdnBuf));
  memset(context->fdnIdx, 0, sizeof(context->fdnIdx));
  memset(context->fdnLp, 0, sizeof(context->fdnLp));
  memset(context->apBufL, 0, sizeof(context->apBufL));
  memset(context->apBufR, 0, sizeof(context->apBufR));
  memset(context->apIdxL, 0, sizeof(context->apIdxL));
  memset(context->apIdxR, 0, sizeof(context->apIdxR));
  memset(&context->bassShelf, 0, sizeof(MoeKoeBiquad));
  memset(&context->vocalPeak, 0, sizeof(MoeKoeBiquad));
  memset(&context->crispAir, 0, sizeof(MoeKoeBiquad));
  mkSetupLowShelf(&context->bassShelf, sr, 135.0, 7.0);
  mkSetupPeaking(&context->vocalPeak, sr, 2400.0, 0.9, 5.5);
  mkSetupHighShelf(&context->crispAir, sr, 6000.0, 3.0);
}`,
    "AudioTapProcessor.m tapPrepare"
  );

  const fxProcessSnippet = `  if (!context || !context->isValid || !context->self) {
    return;
  }

  MTAudioProcessingTapFlags combinedFlags = flags | (flagsOut ? *flagsOut : 0);
  if (combinedFlags & kMTAudioProcessingTapFlag_StartOfStream) {
    memset(context->delayL, 0, sizeof(context->delayL));
    memset(context->delayR, 0, sizeof(context->delayR));
    memset(context->itdBufL, 0, sizeof(context->itdBufL));
    memset(context->itdBufR, 0, sizeof(context->itdBufR));
    context->delayWriteIdx = 0;
    context->itdWriteIdx = 0;
    context->headShadowL = 0.0f;
    context->headShadowR = 0.0f;
    context->revHpPrevL = 0.0f;
    context->revHpPrevR = 0.0f;
    memset(context->laBufL, 0, sizeof(context->laBufL));
    memset(context->laBufR, 0, sizeof(context->laBufR));
    context->laIdx = 0;
    context->laGain = 1.0f;
    memset(context->fdnBuf, 0, sizeof(context->fdnBuf));
    memset(context->fdnIdx, 0, sizeof(context->fdnIdx));
    memset(context->fdnLp, 0, sizeof(context->fdnLp));
    memset(context->apBufL, 0, sizeof(context->apBufL));
    memset(context->apBufR, 0, sizeof(context->apBufR));
    memset(context->apIdxL, 0, sizeof(context->apIdxL));
    memset(context->apIdxR, 0, sizeof(context->apIdxR));
    mkResetBiquadState(&context->bassShelf);
    mkResetBiquadState(&context->vocalPeak);
    mkResetBiquadState(&context->crispAir);
  }

  CMItemCount framesToProcess = numberFrames;
  if (numberFramesOut && *numberFramesOut >= 0 && *numberFramesOut <= numberFrames) {
    framesToProcess = *numberFramesOut;
  }

  int fxMode = atomic_load(&g_moekoeFxMode);
  if (fxMode != MoeKoeFxOff && context->supportedTapProcessingFormat && bufferListInOut && framesToProcess > 0) {
    BOOL nonInterleaved = context->isNonInterleaved;
    Float32 *left = NULL;
    Float32 *right = NULL;
    int stride = 1;
    CMItemCount maxBufferFrames = framesToProcess;
    if (nonInterleaved && bufferListInOut->mNumberBuffers >= 2) {
      left = (Float32 *)bufferListInOut->mBuffers[0].mData;
      right = (Float32 *)bufferListInOut->mBuffers[1].mData;
      stride = 1;
      CMItemCount framesL = (CMItemCount)(bufferListInOut->mBuffers[0].mDataByteSize / sizeof(Float32));
      CMItemCount framesR = (CMItemCount)(bufferListInOut->mBuffers[1].mDataByteSize / sizeof(Float32));
      maxBufferFrames = framesL < framesR ? framesL : framesR;
    } else if (!nonInterleaved && bufferListInOut->mNumberBuffers >= 1 && bufferListInOut->mBuffers[0].mNumberChannels >= 2) {
      Float32 *interleaved = (Float32 *)bufferListInOut->mBuffers[0].mData;
      left = interleaved;
      right = interleaved + 1;
      stride = (int)bufferListInOut->mBuffers[0].mNumberChannels;
      maxBufferFrames = (CMItemCount)(bufferListInOut->mBuffers[0].mDataByteSize / (sizeof(Float32) * (size_t)stride));
    }
    if (framesToProcess > maxBufferFrames) {
      framesToProcess = maxBufferFrames;
    }

    if (left && right) {
      double sr = context->sampleRate > 0 ? context->sampleRate : 44100.0;
      double phaseInc = (2.0 * M_PI / 9.0) / sr;
      float maxItdSamples = (float)(sr * 0.00060);
      int d1 = (int)(sr * 0.023);
      int d2 = (int)(sr * 0.053);
      int d3 = (int)(sr * 0.097);
      if (d1 >= MOEK_REVERB_BUF_SIZE) d1 = MOEK_REVERB_BUF_SIZE - 1;
      if (d2 >= MOEK_REVERB_BUF_SIZE) d2 = MOEK_REVERB_BUF_SIZE - 1;
      if (d3 >= MOEK_REVERB_BUF_SIZE) d3 = MOEK_REVERB_BUF_SIZE - 1;
      int er1L = (int)(sr * 0.0268);
      int er1R = (int)(sr * 0.0281);
      int er2L = (int)(sr * 0.0399);
      int er2R = (int)(sr * 0.0417);
      int er3L = (int)(sr * 0.0563);
      int er3R = (int)(sr * 0.0591);
      if (er1L >= MOEK_REVERB_BUF_SIZE) er1L = MOEK_REVERB_BUF_SIZE - 1;
      if (er1R >= MOEK_REVERB_BUF_SIZE) er1R = MOEK_REVERB_BUF_SIZE - 1;
      if (er2L >= MOEK_REVERB_BUF_SIZE) er2L = MOEK_REVERB_BUF_SIZE - 1;
      if (er2R >= MOEK_REVERB_BUF_SIZE) er2R = MOEK_REVERB_BUF_SIZE - 1;
      if (er3L >= MOEK_REVERB_BUF_SIZE) er3L = MOEK_REVERB_BUF_SIZE - 1;
      if (er3R >= MOEK_REVERB_BUF_SIZE) er3R = MOEK_REVERB_BUF_SIZE - 1;
      int fdnLen[4] = {
        (int)(sr * 0.0313),
        (int)(sr * 0.0379),
        (int)(sr * 0.0467),
        (int)(sr * 0.0571),
      };
      for (int k = 0; k < 4; k++) {
        if (fdnLen[k] < 64) fdnLen[k] = 64;
        if (fdnLen[k] >= MOEK_FDN_BUF_SIZE) fdnLen[k] = MOEK_FDN_BUF_SIZE - 1;
        if (context->fdnIdx[k] < 0 || context->fdnIdx[k] >= fdnLen[k]) {
          context->fdnIdx[k] = 0;
        }
      }
      int apLenL[2] = { (int)(sr * 0.0047), (int)(sr * 0.0083) };
      int apLenR[2] = { (int)(sr * 0.0053), (int)(sr * 0.0091) };
      for (int s = 0; s < 2; s++) {
        if (apLenL[s] < 16) apLenL[s] = 16;
        if (apLenL[s] >= MOEK_AP_BUF_SIZE) apLenL[s] = MOEK_AP_BUF_SIZE - 1;
        if (apLenR[s] < 16) apLenR[s] = 16;
        if (apLenR[s] >= MOEK_AP_BUF_SIZE) apLenR[s] = MOEK_AP_BUF_SIZE - 1;
        if (context->apIdxL[s] < 0 || context->apIdxL[s] >= apLenL[s]) context->apIdxL[s] = 0;
        if (context->apIdxR[s] < 0 || context->apIdxR[s] >= apLenR[s]) context->apIdxR[s] = 0;
      }

      for (CMItemCount i = 0; i < framesToProcess; i++) {
        int idx = (int)i * stride;
        float l = isfinite(left[idx]) ? left[idx] : 0.0f;
        float r = isfinite(right[idx]) ? right[idx] : 0.0f;

        // 1-pole high-pass (~450Hz) for reverb buffer so spatial reflections stay airy, never muddy
        float hpL = l - context->revHpPrevL;
        context->revHpPrevL += 0.06f * hpL;
        float hpR = r - context->revHpPrevR;
        context->revHpPrevR += 0.06f * hpR;

        int wIdx = context->delayWriteIdx;
        context->delayL[wIdx] = hpL;
        context->delayR[wIdx] = hpR;

        if (fxMode == MoeKoeFx8D) {
          float theta = (float)context->panPhase;
          context->panPhase += phaseInc;
          if (context->panPhase >= 2.0 * M_PI) context->panPhase -= 2.0 * M_PI;

          float azSin = sinf(theta);
          float azCos = cosf(theta);

          float mid = (l + r) * 0.5f;
          float side = (l - r) * 0.5f;
          float wideL = mid + side * 1.40f;
          float wideR = mid - side * 1.40f;

          int iw = context->itdWriteIdx;
          context->itdBufL[iw] = wideL;
          context->itdBufR[iw] = wideR;

          float itdMax = (float)(sr * 0.00045);
          float itdL = azSin > 0.0f ? azSin * itdMax : 0.0f;
          float itdR = azSin < 0.0f ? (-azSin) * itdMax : 0.0f;
          float earL = mkReadFracDelay(context->itdBufL, iw, itdL);
          float earR = mkReadFracDelay(context->itdBufR, iw, itdR);
          context->itdWriteIdx = (iw + 1) & (MOEK_ITD_BUF_SIZE - 1);

          float angle = (azSin + 1.0f) * (float)(M_PI * 0.25);
          float gL = 0.42f + 0.64f * cosf(angle);
          float gR = 0.42f + 0.64f * sinf(angle);

          float alphaL = 0.97f - 0.29f * fmaxf(0.0f, azSin);
          float alphaR = 0.97f - 0.29f * fmaxf(0.0f, -azSin);
          context->headShadowL += alphaL * (earL - context->headShadowL);
          context->headShadowR += alphaR * (earR - context->headShadowR);

          float dryL = context->headShadowL * gL * 0.92f;
          float dryR = context->headShadowR * gR * 0.92f;

          int e1L = (wIdx - er1L + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);
          int e1R = (wIdx - er1R + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);
          int e2L = (wIdx - er2L + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);
          int e2R = (wIdx - er2R + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);
          int e3L = (wIdx - er3L + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);
          int e3R = (wIdx - er3R + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);

          float dL = context->delayL[e1L];
          for (int s = 0; s < 2; s++) {
            int ai = context->apIdxL[s];
            float bufOut = context->apBufL[s][ai];
            float apIn = dL + 0.52f * bufOut;
            context->apBufL[s][ai] = mkClamp(apIn);
            dL = bufOut - 0.52f * apIn;
            int nextAi = ai + 1;
            context->apIdxL[s] = nextAi >= apLenL[s] ? 0 : nextAi;
          }
          float dR = context->delayR[e1R];
          for (int s = 0; s < 2; s++) {
            int ai = context->apIdxR[s];
            float bufOut = context->apBufR[s][ai];
            float apIn = dR + 0.52f * bufOut;
            context->apBufR[s][ai] = mkClamp(apIn);
            dR = bufOut - 0.52f * apIn;
            int nextAi = ai + 1;
            context->apIdxR[s] = nextAi >= apLenR[s] ? 0 : nextAi;
          }

          float erL = 0.50f * dL - 0.36f * context->delayR[e2L] + 0.24f * context->delayL[e3L];
          float erR = 0.50f * dR + 0.36f * context->delayL[e2R] - 0.24f * context->delayR[e3R];

          float f0 = context->fdnBuf[0][context->fdnIdx[0]];
          float f1 = context->fdnBuf[1][context->fdnIdx[1]];
          float f2 = context->fdnBuf[2][context->fdnIdx[2]];
          float f3 = context->fdnBuf[3][context->fdnIdx[3]];
          context->fdnLp[0] += 0.74f * (f0 - context->fdnLp[0]); f0 = context->fdnLp[0];
          context->fdnLp[1] += 0.74f * (f1 - context->fdnLp[1]); f1 = context->fdnLp[1];
          context->fdnLp[2] += 0.74f * (f2 - context->fdnLp[2]); f2 = context->fdnLp[2];
          context->fdnLp[3] += 0.74f * (f3 - context->fdnLp[3]); f3 = context->fdnLp[3];

          float hGain = 0.425f;
          context->fdnBuf[0][context->fdnIdx[0]] = mkClamp((f0 + f1 + f2 + f3) * hGain + dL * 0.58f);
          context->fdnBuf[1][context->fdnIdx[1]] = mkClamp((f0 - f1 + f2 - f3) * hGain + dR * 0.58f);
          context->fdnBuf[2][context->fdnIdx[2]] = mkClamp((f0 + f1 - f2 - f3) * hGain - dL * 0.58f);
          context->fdnBuf[3][context->fdnIdx[3]] = mkClamp((f0 - f1 - f2 + f3) * hGain + dR * 0.58f);
          for (int k = 0; k < 4; k++) {
            int nextIdx = context->fdnIdx[k] + 1;
            context->fdnIdx[k] = nextIdx >= fdnLen[k] ? 0 : nextIdx;
          }

          float tailL = 0.45f * (f0 - f2) + 0.26f * (f1 + f3);
          float tailR = 0.45f * (f1 + f3) - 0.26f * (f0 - f2);
          float backAmt = fmaxf(0.0f, -azCos);
          float wetScale = 0.55f + 0.45f * backAmt;
          float wetL = (erL * 0.28f + tailL * 0.52f) * wetScale;
          float wetR = (erR * 0.28f + tailR * 0.52f) * wetScale;

          l = dryL + wetL;
          r = dryR + wetR;
          mkProcessBiquad(&context->crispAir, &l, &r);
          l *= 0.95f;
          r *= 0.95f;
          float peak = fmaxf(fabsf(l), fabsf(r));
          float targetGain = peak > 0.90f ? (0.90f / peak) : 1.0f;
          context->laGain += (targetGain < context->laGain ? 0.18f : 0.0025f) * (targetGain - context->laGain);
          int li = context->laIdx;
          float dl = context->laBufL[li];
          float dr = context->laBufR[li];
          context->laBufL[li] = l;
          context->laBufR[li] = r;
          context->laIdx = (li + 1) & MOEK_LA_MASK;
          l = mkClamp(dl * context->laGain);
          r = mkClamp(dr * context->laGain);
        } else if (fxMode == MoeKoeFx3D) {
          // Crisp 3D spatializer: keep full center vocal punch, widen side, add airy high-passed hall reflection + sparkle
          float mid = (l + r) * 0.5f;
          float side = (l - r) * 0.5f;
          int rIdx1 = (wIdx - d1 + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);
          int rIdx2 = (wIdx - d2 + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);
          float airL = 0.10f * context->delayR[rIdx1] + 0.06f * context->delayL[rIdx2];
          float airR = 0.10f * context->delayL[rIdx1] + 0.06f * context->delayR[rIdx2];
          l = mid * 0.96f + side * 1.75f + airL;
          r = mid * 0.96f - side * 1.75f + airR;
          mkProcessBiquad(&context->crispAir, &l, &r);
          l = mkSoftLimit(l * 0.88f);
          r = mkSoftLimit(r * 0.88f);
        } else if (fxMode == MoeKoeFxStereo) {
          // LX-style crisp Stereo (calibrated to s3_r1_bd: 26.8ms pre-delay, 2-stage all-pass diffusion,
          // crisp early reflections, 4-line Hadamard FDN ~0.68s RT60, wet/dry ~0.42, zero L-R correlation)
          int e1L = (wIdx - er1L + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);
          int e1R = (wIdx - er1R + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);
          int e2L = (wIdx - er2L + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);
          int e2R = (wIdx - er2R + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);
          int e3L = (wIdx - er3L + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);
          int e3R = (wIdx - er3R + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);

          float dL = context->delayL[e1L];
          for (int s = 0; s < 2; s++) {
            int ai = context->apIdxL[s];
            float bufOut = context->apBufL[s][ai];
            float apIn = dL + 0.52f * bufOut;
            context->apBufL[s][ai] = mkClamp(apIn);
            dL = bufOut - 0.52f * apIn;
            int nextAi = ai + 1;
            context->apIdxL[s] = nextAi >= apLenL[s] ? 0 : nextAi;
          }
          float dR = context->delayR[e1R];
          for (int s = 0; s < 2; s++) {
            int ai = context->apIdxR[s];
            float bufOut = context->apBufR[s][ai];
            float apIn = dR + 0.52f * bufOut;
            context->apBufR[s][ai] = mkClamp(apIn);
            dR = bufOut - 0.52f * apIn;
            int nextAi = ai + 1;
            context->apIdxR[s] = nextAi >= apLenR[s] ? 0 : nextAi;
          }

          float erL = 0.50f * dL - 0.36f * context->delayR[e2L] + 0.24f * context->delayL[e3L];
          float erR = 0.50f * dR + 0.36f * context->delayL[e2R] - 0.24f * context->delayR[e3R];

          float f0 = context->fdnBuf[0][context->fdnIdx[0]];
          float f1 = context->fdnBuf[1][context->fdnIdx[1]];
          float f2 = context->fdnBuf[2][context->fdnIdx[2]];
          float f3 = context->fdnBuf[3][context->fdnIdx[3]];
          context->fdnLp[0] += 0.74f * (f0 - context->fdnLp[0]); f0 = context->fdnLp[0];
          context->fdnLp[1] += 0.74f * (f1 - context->fdnLp[1]); f1 = context->fdnLp[1];
          context->fdnLp[2] += 0.74f * (f2 - context->fdnLp[2]); f2 = context->fdnLp[2];
          context->fdnLp[3] += 0.74f * (f3 - context->fdnLp[3]); f3 = context->fdnLp[3];

          const float hGain = 0.425f;
          float t0 = (f0 + f1 + f2 + f3) * hGain;
          float t1 = (f0 - f1 + f2 - f3) * hGain;
          float t2 = (f0 + f1 - f2 - f3) * hGain;
          float t3 = (f0 - f1 - f2 + f3) * hGain;

          context->fdnBuf[0][context->fdnIdx[0]] = mkClamp(t0 + dL * 0.58f);
          context->fdnBuf[1][context->fdnIdx[1]] = mkClamp(t1 + dR * 0.58f);
          context->fdnBuf[2][context->fdnIdx[2]] = mkClamp(t2 - dL * 0.58f);
          context->fdnBuf[3][context->fdnIdx[3]] = mkClamp(t3 + dR * 0.58f);
          for (int k = 0; k < 4; k++) {
            int nextIdx = context->fdnIdx[k] + 1;
            context->fdnIdx[k] = nextIdx >= fdnLen[k] ? 0 : nextIdx;
          }

          float tailL = 0.45f * (f0 - f2) + 0.26f * (f1 + f3);
          float tailR = 0.45f * (f1 + f3) - 0.26f * (f0 - f2);

          float mid = (l + r) * 0.5f;
          float side = (l - r) * 0.5f;
          float dryL = mid + side * 1.50f;
          float dryR = mid - side * 1.50f;

          float wetL = erL * 0.42f + tailL * 0.80f;
          float wetR = erR * 0.42f + tailR * 0.80f;

          l = dryL + wetL;
          r = dryR + wetR;
          mkProcessBiquad(&context->crispAir, &l, &r);
          l = mkUnityLimit(l * 0.96f);
          r = mkUnityLimit(r * 0.96f);
        } else if (fxMode == MoeKoeFxBass) {
          l *= 0.76f;
          r *= 0.76f;
          mkProcessBiquad(&context->bassShelf, &l, &r);
          l = mkClamp(l);
          r = mkClamp(r);
        } else if (fxMode == MoeKoeFxVocal) {
          l *= 0.85f;
          r *= 0.85f;
          mkProcessBiquad(&context->vocalPeak, &l, &r);
          l = mkClamp(l);
          r = mkClamp(r);
        } else if (fxMode == MoeKoeFxLive) {
          int rIdx1 = (wIdx - d1 + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);
          int rIdx2 = (wIdx - d2 + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);
          int rIdx3 = (wIdx - d3 + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);
          float wetL = 0.22f * context->delayL[rIdx1] + 0.16f * context->delayR[rIdx2] + 0.11f * context->delayL[rIdx3];
          float wetR = 0.22f * context->delayR[rIdx1] + 0.16f * context->delayL[rIdx2] + 0.11f * context->delayR[rIdx3];
          float mid = (l + r) * 0.5f;
          float side = (l - r) * 0.5f;
          l = mkSoftLimit((mid * 0.88f + side * 1.35f) + wetL);
          r = mkSoftLimit((mid * 0.88f - side * 1.35f) + wetR);
        }

        left[idx] = l;
        right[idx] = r;
        context->delayWriteIdx = (wIdx + 1) & (MOEK_REVERB_BUF_SIZE - 1);
      }
    }
  }`;

  impl = mustReplace(
    impl,
    `  if (_isTapInstalled && !_isInvalidated) {
    [_player.currentItem setAudioMix:nil];
    _isTapInstalled = NO;
    
    if (_audioProcessingTap) {
      AVAudioTapProcessorContext *context = (AVAudioTapProcessorContext *)MTAudioProcessingTapGetStorage(_audioProcessingTap);
      if (context) {
        context->isValid = NO;
        context->self = NULL;
      }
    }
    
    _audioProcessingTap = NULL;
  }
  
  os_unfair_lock_unlock(&_lock);`,
    `  BOOL wasInstalled = NO;
  MTAudioProcessingTapRef tapToRelease = NULL;
  if (_isTapInstalled && !_isInvalidated) {
    wasInstalled = YES;
    _isTapInstalled = NO;
    tapToRelease = _audioProcessingTap;
    _audioProcessingTap = NULL;
    if (tapToRelease) {
      AVAudioTapProcessorContext *context = (AVAudioTapProcessorContext *)MTAudioProcessingTapGetStorage(tapToRelease);
      if (context) {
        context->isValid = NO;
        context->self = NULL;
      }
    }
  }
  
  os_unfair_lock_unlock(&_lock);

  if (wasInstalled) {
    [_player.currentItem setAudioMix:nil];
  }
  if (tapToRelease) {
    CFRelease(tapToRelease);
  }`,
    "AudioTapProcessor.m uninstallTap unlock-first"
  );

  impl = mustReplace(
    impl,
    `  if (_isTapInstalled) {
    [_player.currentItem setAudioMix:nil];
    _isTapInstalled = NO;
    
    if (_audioProcessingTap) {
      AVAudioTapProcessorContext *context = (AVAudioTapProcessorContext *)MTAudioProcessingTapGetStorage(_audioProcessingTap);
      if (context) {
        context->isValid = NO;
        context->self = NULL;
      }
    }
    _audioProcessingTap = NULL;
  }
  
  os_unfair_lock_unlock(&_lock);`,
    `  BOOL wasInstalled = NO;
  MTAudioProcessingTapRef tapToRelease = NULL;
  if (_isTapInstalled) {
    wasInstalled = YES;
    _isTapInstalled = NO;
    tapToRelease = _audioProcessingTap;
    _audioProcessingTap = NULL;
    if (tapToRelease) {
      AVAudioTapProcessorContext *context = (AVAudioTapProcessorContext *)MTAudioProcessingTapGetStorage(tapToRelease);
      if (context) {
        context->isValid = NO;
        context->self = NULL;
      }
    }
  }
  
  os_unfair_lock_unlock(&_lock);

  if (wasInstalled) {
    [_player.currentItem setAudioMix:nil];
  }
  if (tapToRelease) {
    CFRelease(tapToRelease);
  }`,
    "AudioTapProcessor.m invalidate unlock-first"
  );

  impl = mustReplace(
    impl,
    `  if (!context || !context->isValid || !context->self) {
    return;
  }`,
    fxProcessSnippet,
    "AudioTapProcessor.m tapProcess"
  );

  fs.writeFileSync(implPath, impl, "utf8");
  console.log("[patch-ios-audio-fx] Patched AudioTapProcessor.m");
}

// 3. Patch AudioPlayer.swift:
//    - Import AVFoundation explicitly
//    - Serialize all AVPlayer / audioMix / AudioTap mutations onto DispatchQueue.main via onMainSync
//    - Add .receive(on: DispatchQueue.main) + !isSeeking guards on KVO sinks & periodic time observer
//    - Always use ref.rate = rate (never playImmediately) so decoder & tap prime before clock runs
//    - Detach tap + pause before seeking, then install fresh tap & resume playback after seek finishes
const playerSwiftPath = path.join(iosDir, "AudioPlayer.swift");
let playerSwift = fs.readFileSync(playerSwiftPath, "utf8");

if (!playerSwift.includes("import AVFoundation")) {
  playerSwift = mustReplace(
    playerSwift,
    "import ExpoModulesCore\nimport Combine",
    "import ExpoModulesCore\nimport Combine\nimport AVFoundation",
    "AudioPlayer.swift import AVFoundation"
  );
}

if (!playerSwift.includes("private final class ItemReadyBox")) {
  playerSwift = mustReplace(
    playerSwift,
    `private enum AudioConstants {
  static let playbackStatus = "playbackStatusUpdate"
  static let audioSample = "audioSampleUpdate"
}`,
    `private enum AudioConstants {
  static let playbackStatus = "playbackStatusUpdate"
  static let audioSample = "audioSampleUpdate"
}

private final class ItemReadyBox: @unchecked Sendable {
  private var resumed = false
  var statusCancellable: AnyCancellable?
  var itemCancellable: AnyCancellable?

  func finish(_ ready: Bool, with continuation: CheckedContinuation<Bool, Never>) {
    guard !resumed else { return }
    resumed = true
    statusCancellable?.cancel()
    itemCancellable?.cancel()
    statusCancellable = nil
    itemCancellable = nil
    continuation.resume(returning: ready)
  }
}`,
    "AudioPlayer.swift ItemReadyBox"
  );
}

if (!playerSwift.includes("private func onMainSync")) {
  playerSwift = mustReplace(
    playerSwift,
    `  private var audioProcessor: AudioTapProcessor?
  private var tapInstalled = false
  private var shouldInstallAudioTap = false`,
    `  private var audioProcessor: AudioTapProcessor?
  private var tapInstalled = false
  private var shouldInstallAudioTap = false
  private var isSeeking = false
  private var seekGeneration = 0
  private var shouldResumeAfterPendingSeek = false

  private func onMainSync<T>(_ work: () -> T) -> T {
    if Thread.isMainThread {
      return work()
    }
    return DispatchQueue.main.sync(execute: work)
  }`,
    "AudioPlayer.swift seek state & onMainSync"
  );
}

if (!playerSwift.includes("AudioTapProcessor.currentEffectMode()")) {
  playerSwift = mustReplace(
    playerSwift,
    "          self.samplingEnabled else {",
    "          self.samplingEnabled,\n          AudioTapProcessor.currentEffectMode() == 0 else {",
    "AudioPlayer.swift skip JS sample emit"
  );
  console.log("[patch-ios-audio-fx] Patched AudioPlayer.swift (skip JS emit)");
}

if (!playerSwift.includes("retry installTap when tracks become ready")) {
  playerSwift = mustReplace(
    playerSwift,
    `    timeToken = ref.addPeriodicTimeObserver(forInterval: interval, queue: nil) { [weak self] time in
      guard let self else {
        return
      }

      self.updateStatus(with: [
        "currentTime": time.seconds
      ])
    }`,
    `    timeToken = ref.addPeriodicTimeObserver(forInterval: interval, queue: nil) { [weak self] time in
      guard let self else {
        return
      }

      // retry installTap when tracks become ready
      if !self.isSeeking,
         (self.samplingEnabled || AudioTapProcessor.currentEffectMode() != 0),
         self.audioProcessor?.isTapInstalled != true,
         self.isLoaded {
        self.installTap()
      }

      self.updateStatus(with: [
        "currentTime": time.seconds
      ])
    }`,
    "AudioPlayer.swift retry installTap in registerTimeObserver"
  );
  console.log("[patch-ios-audio-fx] Patched AudioPlayer.swift (auto-retry installTap)");
}

if (!playerSwift.includes("shouldResumeAfterPendingSeek = true")) {
  playerSwift = mustReplace(
    playerSwift,
    `  func play(at rate: Float) {
    ref.actionAtItemEnd = isLooping ? .advance : .pause
    if isLooping {
      enqueueNextLoopItem()
    }
    addPlaybackEndNotification()
    registerTimeObserver()
    ref.playImmediately(atRate: rate)

    if isActiveForLockScreen {
      MediaController.shared.updateNowPlayingInfo(for: self)
    }
  }

  func setSamplingEnabled(enabled: Bool) {
    if samplingEnabled == enabled {
      return
    }
    samplingEnabled = enabled
    if enabled {
      if isLoaded {
        installTap()
      } else {
        shouldInstallAudioTap = true
      }
    } else {
      uninstallTap()
      shouldInstallAudioTap = false
    }
  }`,
    `  func play(at rate: Float) {
    onMainSync {
      #if os(iOS)
      try? AVAudioSession.sharedInstance().setActive(true)
      #endif
      if self.isSeeking {
        self.shouldResumeAfterPendingSeek = true
        return
      }
      self.ref.actionAtItemEnd = self.isLooping ? .advance : .pause
      if self.isLooping {
        self.enqueueNextLoopItem()
      }
      self.addPlaybackEndNotification()
      self.registerTimeObserver()
      self.ref.rate = rate

      if self.isActiveForLockScreen {
        MediaController.shared.updateNowPlayingInfo(for: self)
      }
    }
  }

  func setSamplingEnabled(enabled: Bool) {
    onMainSync {
      if self.samplingEnabled == enabled {
        return
      }
      self.samplingEnabled = enabled
      if enabled {
        if self.isLoaded && !self.isSeeking {
          self.installTap()
        } else {
          self.shouldInstallAudioTap = true
        }
      } else {
        if AudioTapProcessor.currentEffectMode() == 0 {
          self.uninstallTap()
        }
        self.shouldInstallAudioTap = false
      }
    }
  }`,
    "AudioPlayer.swift play(at:) & setSamplingEnabled main-thread safe"
  );
  console.log("[patch-ios-audio-fx] Patched AudioPlayer.swift (play & setSamplingEnabled)");
}

if (!playerSwift.includes(".receive(on: DispatchQueue.main)")) {
  playerSwift = mustReplace(
    playerSwift,
    `  private func setupPublisher() {
    ref.publisher(for: \\.currentItem?.status)
      .sink { [weak self] status in
        guard let self, let status else {
          return
        }
        if status == .readyToPlay {
          self.updateStatus(with: [
            "isLoaded": true
          ])
          if self.isLooping {
            self.enqueueNextLoopItem()
          }
          if shouldInstallAudioTap || samplingEnabled {
            installTap()
            shouldInstallAudioTap = false
          }
        }
        if status == .failed {
          self.updateStatus(with: [
            "error": self.ref.currentItem?.error?.localizedDescription ?? "Unknown error"
          ])
        }
      }
      .store(in: &cancellables)

    ref.publisher(for: \\.currentItem)
      .sink { [weak self] _ in
        guard let self else {
          return
        }
        if self.isLooping {
          self.enqueueNextLoopItem()
          self.addPlaybackEndNotification()
        }
        if self.samplingEnabled && self.isLoaded {
          self.uninstallTap()
          self.installTap()
        }
      }
      .store(in: &cancellables)
  }`,
    `  private func setupPublisher() {
    ref.publisher(for: \\.currentItem?.status)
      .receive(on: DispatchQueue.main)
      .sink { [weak self] status in
        guard let self, let status else {
          return
        }
        if status == .readyToPlay {
          self.updateStatus(with: [
            "isLoaded": true
          ])
          if self.isLooping {
            self.enqueueNextLoopItem()
          }
          if !self.isSeeking,
             (self.shouldInstallAudioTap || self.samplingEnabled || AudioTapProcessor.currentEffectMode() != 0) {
            self.installTap()
            self.shouldInstallAudioTap = false
          }
        }
        if status == .failed {
          self.updateStatus(with: [
            "error": self.ref.currentItem?.error?.localizedDescription ?? "Unknown error"
          ])
        }
      }
      .store(in: &cancellables)

    ref.publisher(for: \\.currentItem)
      .receive(on: DispatchQueue.main)
      .sink { [weak self] _ in
        guard let self else {
          return
        }
        if self.isLooping {
          self.enqueueNextLoopItem()
          self.addPlaybackEndNotification()
        }
        if !self.isSeeking,
           self.isLoaded,
           self.audioProcessor?.isTapInstalled != true,
           (self.samplingEnabled || AudioTapProcessor.currentEffectMode() != 0) {
          self.installTap()
        }
      }
      .store(in: &cancellables)
  }`,
    "AudioPlayer.swift setupPublisher main-thread"
  );
  console.log("[patch-ios-audio-fx] Patched AudioPlayer.swift (setupPublisher)");
}

if (!playerSwift.includes("self.seekGeneration += 1")) {
  playerSwift = mustReplace(
    playerSwift,
    `  func replaceWithPreloadedItem(_ item: AVPlayerItem?) {
    let wasPlaying = ref.timeControlStatus == .playing
    let wasSamplingEnabled = samplingEnabled
    removeQueuedLoopItems()
    ref.pause()

    if samplingEnabled {
      uninstallTap()
    }
    replacePlayerItem(with: item)

    if wasSamplingEnabled {
      shouldInstallAudioTap = true
    }

    if wasPlaying {
      play(at: effectiveRate)
    }
  }

  func replaceCurrentSource(source: AudioSource) {
    self.source = source
    let wasPlaying = ref.timeControlStatus == .playing
    let wasSamplingEnabled = samplingEnabled
    removeQueuedLoopItems()
    ref.pause()

    if samplingEnabled {
      uninstallTap()
    }
    let item = AudioUtils.createAVPlayerItem(from: source)
    replacePlayerItem(with: item)

    if wasSamplingEnabled {
      shouldInstallAudioTap = true
    }

    if wasPlaying {
      onReady { [weak self] in
        guard let self else { return }
        self.play(at: self.effectiveRate)
      }
    }
  }`,
    `  func replaceWithPreloadedItem(_ item: AVPlayerItem?) {
    onMainSync {
      self.seekGeneration += 1
      self.isSeeking = false
      self.shouldResumeAfterPendingSeek = false
      let wasPlaying = self.ref.timeControlStatus == .playing
      let wantsTap = self.samplingEnabled || AudioTapProcessor.currentEffectMode() != 0
      self.removeQueuedLoopItems()
      self.ref.pause()

      if wantsTap || self.audioProcessor?.isTapInstalled == true {
        self.uninstallTap()
      }
      self.replacePlayerItem(with: item)

      if wantsTap {
        self.shouldInstallAudioTap = true
      }

      if wasPlaying {
        self.play(at: self.effectiveRate)
      }
    }
  }

  func replaceCurrentSource(source: AudioSource) {
    onMainSync {
      self.source = source
      self.seekGeneration += 1
      self.isSeeking = false
      self.shouldResumeAfterPendingSeek = false
      let wasPlaying = self.ref.timeControlStatus == .playing
      let wantsTap = self.samplingEnabled || AudioTapProcessor.currentEffectMode() != 0
      self.removeQueuedLoopItems()
      self.ref.pause()

      if wantsTap || self.audioProcessor?.isTapInstalled == true {
        self.uninstallTap()
      }
      let item = AudioUtils.createAVPlayerItem(from: source)
      self.replacePlayerItem(with: item)

      if wantsTap {
        self.shouldInstallAudioTap = true
      }

      if wasPlaying {
        self.onReady { [weak self] in
          guard let self else { return }
          self.play(at: self.effectiveRate)
        }
      }
    }
  }`,
    "AudioPlayer.swift replace methods"
  );
  playerSwift = mustReplace(
    playerSwift,
    `  private func teardownPlayer() {
    removeQueuedLoopItems()
    if samplingEnabled {
      uninstallTap()
    }
    if let timeToken {
      ref.removeTimeObserver(timeToken)
      self.timeToken = nil
    }
    if let endObserver {
      NotificationCenter.default.removeObserver(endObserver)
      self.endObserver = nil
    }
    cancellables.removeAll()
    ref.pause()
  }`,
    `  private func teardownPlayer() {
    onMainSync {
      self.seekGeneration += 1
      self.isSeeking = false
      self.shouldResumeAfterPendingSeek = false
      self.removeQueuedLoopItems()
      if self.samplingEnabled || AudioTapProcessor.currentEffectMode() != 0 || self.audioProcessor?.isTapInstalled == true {
        self.uninstallTap()
      }
      if let timeToken = self.timeToken {
        self.ref.removeTimeObserver(timeToken)
        self.timeToken = nil
      }
      if let endObserver = self.endObserver {
        NotificationCenter.default.removeObserver(endObserver)
        self.endObserver = nil
      }
      self.cancellables.removeAll()
      self.ref.pause()
    }
  }`,
    "AudioPlayer.swift teardownPlayer"
  );
  playerSwift = mustReplace(
    playerSwift,
    `  private func installTap() {
    guard isLoaded else {
      shouldInstallAudioTap = true
      return
    }

    guard audioProcessor?.isTapInstalled != true else {
      tapInstalled = true
      return
    }

    if let audioProcessor {
      audioProcessor.invalidate()
    }

    audioProcessor = AudioTapProcessor(player: ref)
    let success = audioProcessor?.installTap() ?? false
    tapInstalled = success`,
    `  private func installTap() {
    onMainSync {
      guard self.isLoaded else {
        self.shouldInstallAudioTap = true
        return
      }

      guard self.audioProcessor?.isTapInstalled != true else {
        self.tapInstalled = true
        return
      }

      if let audioProcessor = self.audioProcessor {
        audioProcessor.invalidate()
      }

      self.audioProcessor = AudioTapProcessor(player: self.ref)
      let success = self.audioProcessor?.installTap() ?? false
      self.tapInstalled = success`,
    "AudioPlayer.swift installTap onMainSync start"
  );
  playerSwift = mustReplace(
    playerSwift,
    `        self.emit(event: AudioConstants.audioSample, payload: [
          "channels": channels,
          "timestamp": timestamp
        ])
      }
    }
  }

  private func uninstallTap() {
    tapInstalled = false
    audioProcessor?.uninstallTap()
    audioProcessor?.sampleBufferCallback = nil
  }`,
    `        self.emit(event: AudioConstants.audioSample, payload: [
          "channels": channels,
          "timestamp": timestamp
        ])
        }
      }
    }
  }

  private func uninstallTap() {
    onMainSync {
      self.tapInstalled = false
      self.audioProcessor?.uninstallTap()
      self.audioProcessor?.sampleBufferCallback = nil
      self.ref.currentItem?.audioMix = nil
    }
  }`,
    "AudioPlayer.swift installTap/uninstallTap onMainSync"
  );
  playerSwift = mustReplace(
    playerSwift,
    `  func pause() {
    ref.pause()
  }

  func resumePlayback() {
    ref.play()
  }`,
    `  func pause() {
    onMainSync {
      self.shouldResumeAfterPendingSeek = false
      self.ref.pause()
    }
  }

  func resumePlayback() {
    onMainSync {
      self.ref.play()
    }
  }`,
    "AudioPlayer.swift pause & resumePlayback onMainSync"
  );
  console.log("[patch-ios-audio-fx] Patched AudioPlayer.swift (main-thread serialization)");
}

if (!playerSwift.includes("private func waitForItemReady")) {
  playerSwift = mustReplace(
    playerSwift,
    `  func seekTo(seconds: Double, toleranceMillisBefore: Double? = nil, toleranceMillisAfter: Double? = nil) async {
    let time = CMTime(seconds: seconds, preferredTimescale: CMTimeScale(NSEC_PER_SEC))
    let toleranceBefore = toleranceMillisBefore.map {
      CMTime(seconds: $0 / 1000.0, preferredTimescale: CMTimeScale(NSEC_PER_SEC))
    } ?? CMTime.positiveInfinity
    let toleranceAfter = toleranceMillisAfter.map {
      CMTime(seconds: $0 / 1000.0, preferredTimescale: CMTimeScale(NSEC_PER_SEC))
    } ?? CMTime.positiveInfinity

    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      ref.seek(to: time, toleranceBefore: toleranceBefore, toleranceAfter: toleranceAfter) { [weak self] _ in
        if let self {
          self.updateStatus(with: [
            "currentTime": self.currentTime
          ])
        }
        continuation.resume()
      }
    }
  }`,
    `  private func waitForItemReady(_ item: AVPlayerItem, timeoutSeconds: Double = 5.0) async -> Bool {
    let initialStatus = onMainSync { item.status }
    if initialStatus == .readyToPlay {
      return true
    }
    if initialStatus == .failed {
      return false
    }

    return await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
      let box = ItemReadyBox()
      DispatchQueue.main.async { [weak self] in
        guard let self, self.ref.currentItem === item else {
          box.finish(false, with: continuation)
          return
        }
        if item.status == .readyToPlay {
          box.finish(true, with: continuation)
          return
        }
        if item.status == .failed {
          box.finish(false, with: continuation)
          return
        }
        box.statusCancellable = item.publisher(for: \\.status)
          .receive(on: DispatchQueue.main)
          .filter { $0 == .readyToPlay || $0 == .failed }
          .first()
          .sink { status in
            box.finish(status == .readyToPlay, with: continuation)
          }
        box.itemCancellable = self.ref.publisher(for: \\.currentItem)
          .receive(on: DispatchQueue.main)
          .filter { $0 !== item }
          .first()
          .sink { _ in
            box.finish(false, with: continuation)
          }
        DispatchQueue.main.asyncAfter(deadline: .now() + timeoutSeconds) {
          box.finish(item.status == .readyToPlay, with: continuation)
        }
      }
    }
  }

  func seekTo(seconds: Double, toleranceMillisBefore: Double? = nil, toleranceMillisAfter: Double? = nil) async {
    guard let item = onMainSync({ self.ref.currentItem }) else {
      return
    }

    let initialStatus = onMainSync { item.status }
    if initialStatus == .unknown {
      let ready = await waitForItemReady(item)
      guard ready, onMainSync({ self.ref.currentItem === item }) else {
        return
      }
    } else if initialStatus != .readyToPlay {
      return
    }

    let (itemDuration, isLocalFile) = onMainSync {
      (item.duration.seconds, (item.asset as? AVURLAsset)?.url.isFileURL == true)
    }
    let clampedSeconds: Double
    if itemDuration.isFinite && itemDuration > 0 {
      clampedSeconds = min(max(0.0, seconds), max(0.0, itemDuration - 0.05))
    } else {
      clampedSeconds = max(0.0, seconds)
    }

    let time = CMTime(seconds: clampedSeconds, preferredTimescale: CMTimeScale(NSEC_PER_SEC))
    let defaultTolerance = isLocalFile ? CMTime(seconds: 0.05, preferredTimescale: 600) : CMTime(seconds: 0.5, preferredTimescale: 600)
    let toleranceBefore = toleranceMillisBefore.map {
      CMTime(seconds: $0 / 1000.0, preferredTimescale: CMTimeScale(NSEC_PER_SEC))
    } ?? defaultTolerance
    let toleranceAfter = toleranceMillisAfter.map {
      CMTime(seconds: $0 / 1000.0, preferredTimescale: CMTimeScale(NSEC_PER_SEC))
    } ?? defaultTolerance

    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      DispatchQueue.main.async { [weak self] in
        guard let self, self.ref.currentItem === item else {
          continuation.resume()
          return
        }
        if !self.isSeeking {
          self.shouldResumeAfterPendingSeek =
            self.isPlaying ||
            self.ref.rate > 0 ||
            self.ref.timeControlStatus == .waitingToPlayAtSpecifiedRate
        }
        self.seekGeneration += 1
        let mySeekGen = self.seekGeneration
        self.isSeeking = true

        let wantsTap = self.samplingEnabled || AudioTapProcessor.currentEffectMode() != 0
        self.ref.pause()
        if self.audioProcessor?.isTapInstalled == true || item.audioMix != nil {
          self.uninstallTap()
          item.audioMix = nil
        }
        item.cancelPendingSeeks()

        self.ref.seek(to: time, toleranceBefore: toleranceBefore, toleranceAfter: toleranceAfter) { [weak self] finished in
          DispatchQueue.main.async {
            guard let self, mySeekGen == self.seekGeneration else {
              continuation.resume()
              return
            }
            self.isSeeking = false
            let resume = self.shouldResumeAfterPendingSeek
            self.shouldResumeAfterPendingSeek = false
            if finished && self.ref.currentItem === item {
              if wantsTap {
                self.installTap()
              }
              if resume {
                self.play(at: self.effectiveRate)
              }
            }
            self.updateStatus(with: [
              "currentTime": self.currentTime
            ])
            continuation.resume()
          }
        }
      }
    }
  }`,
    "AudioPlayer.swift seekTo detach-tap & fresh-reinstall"
  );
  console.log("[patch-ios-audio-fx] Patched AudioPlayer.swift (seekTo tap detach/reinstall)");
}

fs.writeFileSync(playerSwiftPath, playerSwift, "utf8");

// 4. Patch AudioModule.swift to expose setAudioEffectMode at module level (before Class(AudioPlayer.self))
const moduleSwiftPath = path.join(iosDir, "AudioModule.swift");
let moduleSwift = fs.readFileSync(moduleSwiftPath, "utf8");
moduleSwift = moduleSwift.replace(
  /\n      Function\("setAudioEffectMode"\) \{ \(mode: String\) in\n        AudioTapProcessor\.setEffectMode\(mode\)\n      \}\n/g,
  "\n"
);
if (!moduleSwift.includes('Function("setAudioEffectMode")')) {
  moduleSwift = mustReplace(
    moduleSwift,
    "    Class(AudioPlayer.self) {",
    `    Function("setAudioEffectMode") { (mode: String) in
      AudioTapProcessor.setEffectMode(mode)
    }

    Class(AudioPlayer.self) {`,
    "AudioModule.swift setAudioEffectMode"
  );
  fs.writeFileSync(moduleSwiftPath, moduleSwift, "utf8");
  console.log("[patch-ios-audio-fx] Patched AudioModule.swift (module-level)");
}
if (!moduleSwift.includes("player.wasPlaying = false")) {
  moduleSwift = mustReplace(
    moduleSwift,
    `    switch reason {
    case .oldDeviceUnavailable:
      pauseAllPlayers()
    default:`,
    `    switch reason {
    case .oldDeviceUnavailable:
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        self.registry.allPlayables.forEach { playable in
          if let player = playable as? AudioPlayer {
            if player.isPlaying || player.ref.rate > 0 || player.ref.timeControlStatus == .waitingToPlayAtSpecifiedRate {
              player.wasPlaying = false
              player.pause()
            }
          } else if playable.isPlaying {
            playable.wasPlaying = false
            playable.pause()
          }
        }
      }
    default:`,
    "AudioModule.swift oldDeviceUnavailable main-thread pause"
  );
  fs.writeFileSync(moduleSwiftPath, moduleSwift, "utf8");
  console.log("[patch-ios-audio-fx] Patched AudioModule.swift (oldDeviceUnavailable)");
}

// 5. Patch AudioUtils.swift: enable AVURLAssetPreferPreciseDurationAndTimingKey ONLY for local file:// URLs
//    (avoids remote HTTP MP3 silent-decoder bug while giving exact sample-accurate local seek)
const utilsSwiftPath = path.join(iosDir, "AudioUtils.swift");
let utilsSwift = fs.readFileSync(utilsSwiftPath, "utf8");
if (!utilsSwift.includes("if finalUrl.isFileURL")) {
  utilsSwift = mustReplace(
    utilsSwift,
    `    var options: [String: Any]?
    if let headers = source.headers {
      options = ["AVURLAssetHTTPHeaderFieldsKey": headers]
    }

    let asset = AVURLAsset(url: finalUrl, options: options)`,
    `    var options: [String: Any] = [:]
    if finalUrl.isFileURL {
      options[AVURLAssetPreferPreciseDurationAndTimingKey] = true
    }
    if let headers = source.headers {
      options["AVURLAssetHTTPHeaderFieldsKey"] = headers
    }

    let asset = AVURLAsset(url: finalUrl, options: options.isEmpty ? nil : options)`,
    "AudioUtils.swift local-only precise timing"
  );
  fs.writeFileSync(utilsSwiftPath, utilsSwift, "utf8");
  console.log("[patch-ios-audio-fx] Patched AudioUtils.swift (local-only precise timing)");
}

// 6. Patch MediaController.swift: route Lock Screen scrub and +/-10s skip through AudioPlayer.seekTo()
const mediaControllerPath = path.join(iosDir, "MediaController.swift");
let mediaController = fs.readFileSync(mediaControllerPath, "utf8");
if (!mediaController.includes("await player.seekTo(seconds: targetSeconds)")) {
  mediaController = mustReplace(
    mediaController,
    `      let seekTime = CMTime(seconds: event.positionTime, preferredTimescale: 1)
      player.ref.seek(to: seekTime)`,
    `      let targetSeconds = max(0.0, event.positionTime)
      Task {
        await player.seekTo(seconds: targetSeconds)
      }`,
    "MediaController.swift changePlaybackPositionCommand"
  );
  mediaController = mustReplace(
    mediaController,
    `      let currentTime = player.ref.currentTime()
      let seekTime = currentTime + CMTime(seconds: event.interval, preferredTimescale: 1)
      player.ref.seek(to: seekTime, toleranceBefore: .zero, toleranceAfter: .zero)`,
    `      let targetSeconds = max(0.0, player.currentTime + event.interval)
      Task {
        await player.seekTo(seconds: targetSeconds)
      }`,
    "MediaController.swift skipForwardCommand"
  );
  mediaController = mustReplace(
    mediaController,
    `      let currentTime = player.ref.currentTime()
      let seekTime = currentTime - CMTime(seconds: event.interval, preferredTimescale: 1)
      player.ref.seek(to: seekTime, toleranceBefore: .zero, toleranceAfter: .zero)`,
    `      let targetSeconds = max(0.0, player.currentTime - event.interval)
      Task {
        await player.seekTo(seconds: targetSeconds)
      }`,
    "MediaController.swift skipBackwardCommand"
  );
  fs.writeFileSync(mediaControllerPath, mediaController, "utf8");
  console.log("[patch-ios-audio-fx] Patched MediaController.swift (safe lock screen seek)");
}
if (!mediaController.includes("remoteCommandCenter.togglePlayPauseCommand.removeTarget(nil)")) {
  mediaController = mustReplace(
    mediaController,
    `  private func enableRemoteCommands(options: LockScreenOptions?) {
    remoteCommandCenter.playCommand.addTarget { [weak self] _ in`,
    `  private func enableRemoteCommands(options: LockScreenOptions?) {
    remoteCommandCenter.playCommand.removeTarget(nil)
    remoteCommandCenter.pauseCommand.removeTarget(nil)
    remoteCommandCenter.togglePlayPauseCommand.removeTarget(nil)
    remoteCommandCenter.changePlaybackPositionCommand.removeTarget(nil)
    remoteCommandCenter.skipForwardCommand.removeTarget(nil)
    remoteCommandCenter.skipBackwardCommand.removeTarget(nil)

    remoteCommandCenter.playCommand.addTarget { [weak self] _ in`,
    "MediaController.swift deduplicate enableRemoteCommands targets"
  );
  mediaController = mustReplace(
    mediaController,
    `    remoteCommandCenter.pauseCommand.addTarget { [weak self] _ in
      guard let player = self?.activePlayer else {
        return .commandFailed
      }

      player.ref.pause()
      return .success
    }

    remoteCommandCenter.togglePlayPauseCommand.addTarget { [weak self] _ in
      guard let player = self?.activePlayer else {
        return .commandFailed
      }

      if player.isPlaying {
        player.ref.pause()
      } else {`,
    `    remoteCommandCenter.pauseCommand.addTarget { [weak self] _ in
      guard let player = self?.activePlayer else {
        return .commandFailed
      }

      player.pause()
      return .success
    }

    remoteCommandCenter.togglePlayPauseCommand.addTarget { [weak self] _ in
      guard let player = self?.activePlayer else {
        return .commandFailed
      }

      if player.isPlaying || player.ref.rate > 0 || player.ref.timeControlStatus == .waitingToPlayAtSpecifiedRate {
        player.pause()
      } else {`,
    "MediaController.swift safe pauseCommand and togglePlayPauseCommand"
  );
  mediaController = mustReplace(
    mediaController,
    `    // Remove event targets
    remoteCommandCenter.playCommand.removeTarget(self)
    remoteCommandCenter.pauseCommand.removeTarget(self)
    remoteCommandCenter.togglePlayPauseCommand.removeTarget(self)
    remoteCommandCenter.changePlaybackPositionCommand.removeTarget(self)
    remoteCommandCenter.skipForwardCommand.removeTarget(self)
    remoteCommandCenter.skipBackwardCommand.removeTarget(self)`,
    `    // Remove event targets
    remoteCommandCenter.playCommand.removeTarget(nil)
    remoteCommandCenter.pauseCommand.removeTarget(nil)
    remoteCommandCenter.togglePlayPauseCommand.removeTarget(nil)
    remoteCommandCenter.changePlaybackPositionCommand.removeTarget(nil)
    remoteCommandCenter.skipForwardCommand.removeTarget(nil)
    remoteCommandCenter.skipBackwardCommand.removeTarget(nil)`,
    "MediaController.swift removeTarget(nil) on disableRemoteCommands"
  );
  fs.writeFileSync(mediaControllerPath, mediaController, "utf8");
  console.log("[patch-ios-audio-fx] Patched MediaController.swift (remote command cleanup)");
}

// 7. Harden AudioPlayer.swift: avoid mutating audioMix while rate > 0 and recover on AVPlayerItemPlaybackStalled
let latestPlayerSwift = fs.readFileSync(playerSwiftPath, "utf8");
if (!latestPlayerSwift.includes("private func installTapSafely()")) {
  latestPlayerSwift = mustReplace(
    latestPlayerSwift,
    `  private var shouldResumeAfterPendingSeek = false`,
    `  private var shouldResumeAfterPendingSeek = false
  private var stalledObserver: NSObjectProtocol?

  private func installTapSafely() {
    onMainSync {
      guard self.isLoaded, !self.isSeeking else {
        return
      }
      if self.audioProcessor?.isTapInstalled == true {
        self.tapInstalled = true
        return
      }
      let savedRate = self.ref.rate
      if savedRate > 0 {
        self.ref.pause()
      }
      self.installTap()
      if savedRate > 0 && !self.isSeeking {
        self.ref.rate = savedRate
      }
    }
  }`,
    "AudioPlayer.swift installTapSafely"
  );

  latestPlayerSwift = latestPlayerSwift.replace(
    `      self.addPlaybackEndNotification()
      self.registerTimeObserver()
      self.ref.rate = rate`,
    `      if !self.isSeeking,
         self.isLoaded,
         self.audioProcessor?.isTapInstalled != true,
         (self.samplingEnabled || AudioTapProcessor.currentEffectMode() != 0) {
        self.installTap()
        self.shouldInstallAudioTap = false
      }
      self.addPlaybackEndNotification()
      self.registerTimeObserver()
      self.ref.rate = rate`
  );

  latestPlayerSwift = latestPlayerSwift.replace(
    `          if !self.isSeeking,
             (self.shouldInstallAudioTap || self.samplingEnabled || AudioTapProcessor.currentEffectMode() != 0) {
            self.installTap()
            self.shouldInstallAudioTap = false
          }`,
    `          if !self.isSeeking,
             (self.shouldInstallAudioTap || self.samplingEnabled || AudioTapProcessor.currentEffectMode() != 0) {
            self.installTapSafely()
            self.shouldInstallAudioTap = false
          }`
  );

  latestPlayerSwift = latestPlayerSwift.replace(
    `        if !self.isSeeking,
           self.isLoaded,
           self.audioProcessor?.isTapInstalled != true,
           (self.samplingEnabled || AudioTapProcessor.currentEffectMode() != 0) {
          self.installTap()
        }`,
    `        if !self.isSeeking,
           self.isLoaded,
           self.audioProcessor?.isTapInstalled != true,
           (self.samplingEnabled || AudioTapProcessor.currentEffectMode() != 0) {
          self.installTapSafely()
        }`
  );

  latestPlayerSwift = latestPlayerSwift.replace(
    `      if !self.isSeeking,
         (self.samplingEnabled || AudioTapProcessor.currentEffectMode() != 0),
         self.audioProcessor?.isTapInstalled != true,
         self.isLoaded {
        self.installTap()
      }`,
    `      if !self.isSeeking,
         (self.samplingEnabled || AudioTapProcessor.currentEffectMode() != 0),
         self.audioProcessor?.isTapInstalled != true,
         self.isLoaded {
        self.installTapSafely()
      }`
  );

  latestPlayerSwift = mustReplace(
    latestPlayerSwift,
    `    if let endObserver {
      NotificationCenter.default.removeObserver(endObserver)
    }`,
    `    if let endObserver {
      NotificationCenter.default.removeObserver(endObserver)
    }
    if let stalledObserver {
      NotificationCenter.default.removeObserver(stalledObserver)
      self.stalledObserver = nil
    }
    stalledObserver = NotificationCenter.default.addObserver(
      forName: .AVPlayerItemPlaybackStalled,
      object: ref.currentItem,
      queue: .main
    ) { [weak self] _ in
      guard let self, !self.isSeeking else {
        return
      }
      if self.isPlaying || self.ref.timeControlStatus == .waitingToPlayAtSpecifiedRate {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
          guard let self, !self.isSeeking else {
            return
          }
          if self.ref.currentItem?.status == .readyToPlay,
             self.ref.rate == 0,
             self.wasPlaying || self.ref.timeControlStatus == .waitingToPlayAtSpecifiedRate {
            self.ref.play()
          }
        }
      }
    }`,
    "AudioPlayer.swift AVPlayerItemPlaybackStalled observer"
  );

  latestPlayerSwift = mustReplace(
    latestPlayerSwift,
    `      if let endObserver = self.endObserver {
        NotificationCenter.default.removeObserver(endObserver)
        self.endObserver = nil
      }`,
    `      if let endObserver = self.endObserver {
        NotificationCenter.default.removeObserver(endObserver)
        self.endObserver = nil
      }
      if let stalledObserver = self.stalledObserver {
        NotificationCenter.default.removeObserver(stalledObserver)
        self.stalledObserver = nil
      }`,
    "AudioPlayer.swift teardownPlayer stalledObserver cleanup"
  );

  fs.writeFileSync(playerSwiftPath, latestPlayerSwift, "utf8");
  console.log("[patch-ios-audio-fx] Patched AudioPlayer.swift (safe audioMix attach & stall recovery)");
}
