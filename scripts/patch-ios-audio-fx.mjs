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
#define MOEK_HRTF_AZIMUTHS 37
#define MOEK_HRTF_TAPS 128
#define MOEK_HRTF_BLOCK 256
#define MOEK_HRTF_FFT 512
#define MOEK_LA_SIZE 128
#define MOEK_LA_MASK (MOEK_LA_SIZE - 1)

static atomic_int g_kemarReady = 0;
static int g_bitRev[MOEK_HRTF_FFT];
static float g_cosTable[MOEK_HRTF_FFT / 2];
static float g_sinTable[MOEK_HRTF_FFT / 2];
static float g_hrtfSpecLRe[MOEK_HRTF_AZIMUTHS][MOEK_HRTF_FFT];
static float g_hrtfSpecLIm[MOEK_HRTF_AZIMUTHS][MOEK_HRTF_FFT];
static float g_hrtfSpecRRe[MOEK_HRTF_AZIMUTHS][MOEK_HRTF_FFT];
static float g_hrtfSpecRIm[MOEK_HRTF_AZIMUTHS][MOEK_HRTF_FFT];

static void mkFft512(float *re, float *im, BOOL inverse) {
  for (int i = 0; i < MOEK_HRTF_FFT; i++) {
    int j = g_bitRev[i];
    if (i < j) {
      float tr = re[i]; re[i] = re[j]; re[j] = tr;
      float ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (int len = 2; len <= MOEK_HRTF_FFT; len <<= 1) {
    int half = len >> 1;
    int step = MOEK_HRTF_FFT / len;
    for (int i = 0; i < MOEK_HRTF_FFT; i += len) {
      int idx = 0;
      for (int j = 0; j < half; j++) {
        float c = g_cosTable[idx];
        float s = inverse ? g_sinTable[idx] : -g_sinTable[idx];
        float uRe = re[i + j];
        float uIm = im[i + j];
        float vRe = re[i + j + half] * c - im[i + j + half] * s;
        float vIm = re[i + j + half] * s + im[i + j + half] * c;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        idx += step;
      }
    }
  }
  if (inverse) {
    float invN = 1.0f / (float)MOEK_HRTF_FFT;
    for (int i = 0; i < MOEK_HRTF_FFT; i++) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

static void mkEnsureKemarInit(void) {
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    for (int i = 0; i < MOEK_HRTF_FFT; i++) {
      int x = i, r = 0;
      for (int b = 0; b < 9; b++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
      }
      g_bitRev[i] = r;
    }
    for (int i = 0; i < MOEK_HRTF_FFT / 2; i++) {
      double angle = 2.0 * M_PI * i / (double)MOEK_HRTF_FFT;
      g_cosTable[i] = (float)cos(angle);
      g_sinTable[i] = (float)sin(angle);
    }
    NSString *b64 = @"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";
    NSData *raw = [[NSData alloc] initWithBase64EncodedString:b64 options:0];
    if (raw && raw.length >= (NSUInteger)(MOEK_HRTF_AZIMUTHS * 2 * MOEK_HRTF_TAPS * 2)) {
      const int16_t *samples = (const int16_t *)raw.bytes;
      for (int a = 0; a < MOEK_HRTF_AZIMUTHS; a++) {
        memset(g_hrtfSpecLRe[a], 0, sizeof(g_hrtfSpecLRe[a]));
        memset(g_hrtfSpecLIm[a], 0, sizeof(g_hrtfSpecLIm[a]));
        memset(g_hrtfSpecRRe[a], 0, sizeof(g_hrtfSpecRRe[a]));
        memset(g_hrtfSpecRIm[a], 0, sizeof(g_hrtfSpecRIm[a]));
        for (int t = 0; t < MOEK_HRTF_TAPS; t++) {
          g_hrtfSpecLRe[a][t] = (float)samples[a * 2 * MOEK_HRTF_TAPS + t] / 32768.0f;
          g_hrtfSpecRRe[a][t] = (float)samples[a * 2 * MOEK_HRTF_TAPS + MOEK_HRTF_TAPS + t] / 32768.0f;
        }
        mkFft512(g_hrtfSpecLRe[a], g_hrtfSpecLIm[a], NO);
        mkFft512(g_hrtfSpecRRe[a], g_hrtfSpecRIm[a], NO);
      }
    }
    atomic_store(&g_kemarReady, 1);
  });
}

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
  float hrtfIn[MOEK_HRTF_BLOCK];
  float hrtfSideIn[MOEK_HRTF_BLOCK];
  float hrtfSideOut[MOEK_HRTF_BLOCK];
  float hrtfOutL[MOEK_HRTF_BLOCK];
  float hrtfOutR[MOEK_HRTF_BLOCK];
  float hrtfTailL[MOEK_HRTF_BLOCK];
  float hrtfTailR[MOEK_HRTF_BLOCK];
  int hrtfPos;
  float fftRe[MOEK_HRTF_FFT];
  float fftIm[MOEK_HRTF_FFT];
  float specLRe[MOEK_HRTF_FFT];
  float specLIm[MOEK_HRTF_FFT];
  float specRRe[MOEK_HRTF_FFT];
  float specRIm[MOEK_HRTF_FFT];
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
  mkEnsureKemarInit();
  memset(context->hrtfIn, 0, sizeof(context->hrtfIn));
  memset(context->hrtfSideIn, 0, sizeof(context->hrtfSideIn));
  memset(context->hrtfSideOut, 0, sizeof(context->hrtfSideOut));
  memset(context->hrtfOutL, 0, sizeof(context->hrtfOutL));
  memset(context->hrtfOutR, 0, sizeof(context->hrtfOutR));
  memset(context->hrtfTailL, 0, sizeof(context->hrtfTailL));
  memset(context->hrtfTailR, 0, sizeof(context->hrtfTailR));
  context->hrtfPos = 0;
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
    memset(context->hrtfIn, 0, sizeof(context->hrtfIn));
    memset(context->hrtfSideIn, 0, sizeof(context->hrtfSideIn));
    memset(context->hrtfSideOut, 0, sizeof(context->hrtfSideOut));
    memset(context->hrtfOutL, 0, sizeof(context->hrtfOutL));
    memset(context->hrtfOutR, 0, sizeof(context->hrtfOutR));
    memset(context->hrtfTailL, 0, sizeof(context->hrtfTailL));
    memset(context->hrtfTailR, 0, sizeof(context->hrtfTailR));
    context->hrtfPos = 0;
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
          float mono = (l + r) * 0.7071f;
          float side = (l - r) * 0.5f;
          int hPos = context->hrtfPos;
          context->hrtfIn[hPos] = mono;
          context->hrtfSideIn[hPos] = side;
          float rotL = context->hrtfOutL[hPos];
          float rotR = context->hrtfOutR[hPos];
          float sideOut = context->hrtfSideOut[hPos];
          hPos += 1;
          if (hPos >= MOEK_HRTF_BLOCK) {
            if (atomic_load(&g_kemarReady) == 1) {
              for (int k = 0; k < MOEK_HRTF_BLOCK; k++) {
                context->fftRe[k] = context->hrtfIn[k];
                context->fftIm[k] = 0.0f;
                context->hrtfSideOut[k] = context->hrtfSideIn[k];
              }
              for (int k = MOEK_HRTF_BLOCK; k < MOEK_HRTF_FFT; k++) {
                context->fftRe[k] = 0.0f;
                context->fftIm[k] = 0.0f;
              }
              mkFft512(context->fftRe, context->fftIm, NO);

              double phaseIncBlock = (2.0 * M_PI / 9.0) * (double)MOEK_HRTF_BLOCK / sr;
              double azRad = context->panPhase;
              context->panPhase += phaseIncBlock;
              if (context->panPhase >= 2.0 * M_PI) context->panPhase -= 2.0 * M_PI;

              double azDeg = fmod(azRad * 180.0 / M_PI, 360.0);
              if (azDeg < 0.0) azDeg += 360.0;
              BOOL swapLR = azDeg > 180.0;
              double symDeg = swapLR ? (360.0 - azDeg) : azDeg;
              double fIdx = symDeg / 5.0;
              int i0 = (int)fIdx;
              if (i0 < 0) i0 = 0;
              if (i0 > MOEK_HRTF_AZIMUTHS - 2) i0 = MOEK_HRTF_AZIMUTHS - 2;
              int i1 = i0 + 1;
              float frac = (float)(fIdx - (double)i0);
              float invFrac = 1.0f - frac;

              for (int k = 0; k < MOEK_HRTF_FFT; k++) {
                float inRe = context->fftRe[k];
                float inIm = context->fftIm[k];
                float hLRe = g_hrtfSpecLRe[i0][k] * invFrac + g_hrtfSpecLRe[i1][k] * frac;
                float hLIm = g_hrtfSpecLIm[i0][k] * invFrac + g_hrtfSpecLIm[i1][k] * frac;
                float hRRe = g_hrtfSpecRRe[i0][k] * invFrac + g_hrtfSpecRRe[i1][k] * frac;
                float hRIm = g_hrtfSpecRIm[i0][k] * invFrac + g_hrtfSpecRIm[i1][k] * frac;

                context->specLRe[k] = inRe * hLRe - inIm * hLIm;
                context->specLIm[k] = inRe * hLIm + inIm * hLRe;
                context->specRRe[k] = inRe * hRRe - inIm * hRIm;
                context->specRIm[k] = inRe * hRIm + inIm * hRRe;
              }
              mkFft512(context->specLRe, context->specLIm, YES);
              mkFft512(context->specRRe, context->specRIm, YES);

              for (int k = 0; k < MOEK_HRTF_BLOCK; k++) {
                float oL = (context->specLRe[k] + context->hrtfTailL[k]) * 0.55f;
                float oR = (context->specRRe[k] + context->hrtfTailR[k]) * 0.55f;
                if (swapLR) {
                  context->hrtfOutL[k] = oR;
                  context->hrtfOutR[k] = oL;
                } else {
                  context->hrtfOutL[k] = oL;
                  context->hrtfOutR[k] = oR;
                }
                context->hrtfTailL[k] = context->specLRe[k + MOEK_HRTF_BLOCK];
                context->hrtfTailR[k] = context->specRRe[k + MOEK_HRTF_BLOCK];
              }
            }
            hPos = 0;
          }
          context->hrtfPos = hPos;

          float dryL = rotL + sideOut * 0.16f;
          float dryR = rotR - sideOut * 0.16f;

          int e1L = (wIdx - er1L + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);
          int e1R = (wIdx - er1R + MOEK_REVERB_BUF_SIZE) & (MOEK_REVERB_BUF_SIZE - 1);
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

          float f0 = context->fdnBuf[0][context->fdnIdx[0]];
          float f1 = context->fdnBuf[1][context->fdnIdx[1]];
          float f2 = context->fdnBuf[2][context->fdnIdx[2]];
          float f3 = context->fdnBuf[3][context->fdnIdx[3]];
          context->fdnLp[0] += 0.74f * (f0 - context->fdnLp[0]); f0 = context->fdnLp[0];
          context->fdnLp[1] += 0.74f * (f1 - context->fdnLp[1]); f1 = context->fdnLp[1];
          context->fdnLp[2] += 0.74f * (f2 - context->fdnLp[2]); f2 = context->fdnLp[2];
          context->fdnLp[3] += 0.74f * (f3 - context->fdnLp[3]); f3 = context->fdnLp[3];

          float hGain = 0.425f;
          context->fdnBuf[0][context->fdnIdx[0]] = mkClamp((f0 + f1 + f2 + f3) * hGain + dL * 0.55f);
          context->fdnBuf[1][context->fdnIdx[1]] = mkClamp((f0 - f1 + f2 - f3) * hGain + dR * 0.55f);
          context->fdnBuf[2][context->fdnIdx[2]] = mkClamp((f0 + f1 - f2 - f3) * hGain - dL * 0.55f);
          context->fdnBuf[3][context->fdnIdx[3]] = mkClamp((f0 - f1 - f2 + f3) * hGain + dR * 0.55f);
          for (int k = 0; k < 4; k++) {
            int nextIdx = context->fdnIdx[k] + 1;
            context->fdnIdx[k] = nextIdx >= fdnLen[k] ? 0 : nextIdx;
          }

          float backAmt = fmaxf(0.0f, -cosf((float)context->panPhase));
          float revScale = 0.22f + 0.14f * backAmt;
          float tailL = 0.45f * (f0 - f2) + 0.26f * (f1 + f3);
          float tailR = 0.45f * (f1 + f3) - 0.26f * (f0 - f2);
          float wetL = (dL * 0.35f + tailL * 0.65f) * revScale;
          float wetR = (dR * 0.35f + tailR * 0.65f) * revScale;

          l = dryL + wetL;
          r = dryR + wetR;
          mkProcessBiquad(&context->crispAir, &l, &r);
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
