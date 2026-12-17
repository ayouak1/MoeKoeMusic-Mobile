import fs from "node:fs";
import path from "node:path";

const androidDir = process.env.EXPO_AUDIO_ANDROID_DIR
  ? path.resolve(process.env.EXPO_AUDIO_ANDROID_DIR)
  : path.resolve("node_modules/expo-audio/android/src/main/java/expo/modules/audio");

if (!fs.existsSync(androidDir)) {
  console.log("[patch-android-audio-fx] expo-audio/android not found, skipping.");
  process.exit(0);
}

function mustReplace(content, target, replacement, label) {
  if (!content.includes(target)) {
    throw new Error(`[patch-android-audio-fx] Target not found for: ${label}`);
  }
  return content.replace(target, replacement);
}

// 0. Strip android.publication from expo-module.config.json so Expo autolinking builds from source
const expoAudioRoot = path.resolve(androidDir, "../../../../../../..");
const moduleConfigPath = path.join(expoAudioRoot, "expo-module.config.json");
if (fs.existsSync(moduleConfigPath)) {
  const moduleConfig = JSON.parse(fs.readFileSync(moduleConfigPath, "utf8"));
  if (moduleConfig?.android?.publication) {
    delete moduleConfig.android.publication;
    fs.writeFileSync(moduleConfigPath, JSON.stringify(moduleConfig, null, 2) + "\n", "utf8");
    console.log("[patch-android-audio-fx] Removed android.publication from expo-module.config.json (forcing source build)");
  }
}

// 1. Write MoeKoeAudioProcessor.kt (Media3 BaseAudioProcessor with all 6 real-time DSP effects)
const processorKtPath = path.join(androidDir, "MoeKoeAudioProcessor.kt");
const processorKt = `package expo.modules.audio

import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor.AudioFormat
import androidx.media3.common.audio.AudioProcessor.StreamMetadata
import androidx.media3.common.audio.BaseAudioProcessor
import androidx.media3.common.util.UnstableApi
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.*

object MoeKoeAudioFxState {
  const val FX_OFF = 0
  const val FX_8D = 1
  const val FX_3D = 2
  const val FX_STEREO = 3
  const val FX_BASS = 4
  const val FX_VOCAL = 5
  const val FX_LIVE = 6

  private val currentMode = AtomicInteger(FX_OFF)

  fun setEffectMode(mode: String) {
    val next = when (mode) {
      "8d" -> FX_8D
      "3d" -> FX_3D
      "stereo" -> FX_STEREO
      "bass" -> FX_BASS
      "vocal" -> FX_VOCAL
      "live" -> FX_LIVE
      else -> FX_OFF
    }
    currentMode.set(next)
  }

  fun getEffectMode(): Int = currentMode.get()
}

@UnstableApi
class MoeKoeAudioProcessor : BaseAudioProcessor() {
  companion object {
    private const val REVERB_BUF_SIZE = 16384
    private const val REVERB_BUF_MASK = REVERB_BUF_SIZE - 1
    private const val ITD_BUF_SIZE = 128
    private const val ITD_BUF_MASK = ITD_BUF_SIZE - 1
    private const val FDN_BUF_SIZE = 8192
    private const val AP_BUF_SIZE = 1024
    private const val LA_SIZE = 128
    private const val LA_MASK = LA_SIZE - 1
  }

  private class Biquad {
    var b0 = 1f
    var b1 = 0f
    var b2 = 0f
    var a1 = 0f
    var a2 = 0f
    var x1L = 0f
    var x2L = 0f
    var y1L = 0f
    var y2L = 0f
    var x1R = 0f
    var x2R = 0f
    var y1R = 0f
    var y2R = 0f
    var procL = 0f
    var procR = 0f

    fun resetState() {
      x1L = 0f; x2L = 0f; y1L = 0f; y2L = 0f
      x1R = 0f; x2R = 0f; y1R = 0f; y2R = 0f
    }

    fun setupLowShelf(sampleRate: Double, freq: Double, gainDb: Double) {
      val a = 10.0.pow(gainDb / 40.0)
      val w0 = 2.0 * PI * freq / sampleRate
      val cosw0 = cos(w0)
      val sinw0 = sin(w0)
      val alpha = sinw0 / 2.0 * sqrt(2.0)
      val sqrtA2Alpha = 2.0 * sqrt(a) * alpha
      val a0 = (a + 1.0) + (a - 1.0) * cosw0 + sqrtA2Alpha
      b0 = ((a * ((a + 1.0) - (a - 1.0) * cosw0 + sqrtA2Alpha)) / a0).toFloat()
      b1 = ((2.0 * a * ((a - 1.0) - (a + 1.0) * cosw0)) / a0).toFloat()
      b2 = ((a * ((a + 1.0) - (a - 1.0) * cosw0 - sqrtA2Alpha)) / a0).toFloat()
      a1 = ((-2.0 * ((a - 1.0) + (a + 1.0) * cosw0)) / a0).toFloat()
      a2 = (((a + 1.0) + (a - 1.0) * cosw0 - sqrtA2Alpha) / a0).toFloat()
    }

    fun setupHighShelf(sampleRate: Double, freq: Double, gainDb: Double) {
      val a = 10.0.pow(gainDb / 40.0)
      val w0 = 2.0 * PI * freq / sampleRate
      val cosw0 = cos(w0)
      val sinw0 = sin(w0)
      val alpha = sinw0 / 2.0 * sqrt(2.0)
      val sqrtA2Alpha = 2.0 * sqrt(a) * alpha
      val a0 = (a + 1.0) - (a - 1.0) * cosw0 + sqrtA2Alpha
      b0 = ((a * ((a + 1.0) + (a - 1.0) * cosw0 + sqrtA2Alpha)) / a0).toFloat()
      b1 = ((-2.0 * a * ((a - 1.0) + (a + 1.0) * cosw0)) / a0).toFloat()
      b2 = ((a * ((a + 1.0) + (a - 1.0) * cosw0 - sqrtA2Alpha)) / a0).toFloat()
      a1 = ((2.0 * ((a - 1.0) - (a + 1.0) * cosw0)) / a0).toFloat()
      a2 = (((a + 1.0) - (a - 1.0) * cosw0 - sqrtA2Alpha) / a0).toFloat()
    }

    fun setupPeaking(sampleRate: Double, freq: Double, q: Double, gainDb: Double) {
      val a = 10.0.pow(gainDb / 40.0)
      val w0 = 2.0 * PI * freq / sampleRate
      val cosw0 = cos(w0)
      val sinw0 = sin(w0)
      val alpha = sinw0 / (2.0 * q)
      val a0 = 1.0 + alpha / a
      b0 = ((1.0 + alpha * a) / a0).toFloat()
      b1 = ((-2.0 * cosw0) / a0).toFloat()
      b2 = ((1.0 - alpha * a) / a0).toFloat()
      a1 = ((-2.0 * cosw0) / a0).toFloat()
      a2 = ((1.0 - alpha / a) / a0).toFloat()
    }

    fun processSample(rawL: Float, rawR: Float) {
      val inL = if (rawL.isFinite()) rawL else 0f
      var outL = b0 * inL + b1 * x1L + b2 * x2L - a1 * y1L - a2 * y2L
      if (!outL.isFinite()) {
        resetState()
        outL = inL
      } else {
        x2L = x1L; x1L = inL
        y2L = y1L; y1L = outL
      }
      procL = outL

      val inR = if (rawR.isFinite()) rawR else 0f
      var outR = b0 * inR + b1 * x1R + b2 * x2R - a1 * y1R - a2 * y2R
      if (!outR.isFinite()) {
        resetState()
        outR = inR
      } else {
        x2R = x1R; x1R = inR
        y2R = y1R; y1R = outR
      }
      procR = outR
    }
  }

  private val delayL = FloatArray(REVERB_BUF_SIZE)
  private val delayR = FloatArray(REVERB_BUF_SIZE)
  private var delayWriteIdx = 0

  private val itdBufL = FloatArray(ITD_BUF_SIZE)
  private val itdBufR = FloatArray(ITD_BUF_SIZE)
  private var itdWriteIdx = 0

  private val fdnBuf = Array(4) { FloatArray(FDN_BUF_SIZE) }
  private val fdnIdx = IntArray(4)
  private val fdnLp = FloatArray(4)

  private val apBufL = Array(2) { FloatArray(AP_BUF_SIZE) }
  private val apBufR = Array(2) { FloatArray(AP_BUF_SIZE) }
  private val apIdxL = IntArray(2)
  private val apIdxR = IntArray(2)

  private val fdnLen = IntArray(4)
  private val apLenL = IntArray(2)
  private val apLenR = IntArray(2)

  private var panPhase = 0.0
  private var headShadowL = 0f
  private var headShadowR = 0f
  private var revHpPrevL = 0f
  private var revHpPrevR = 0f
  private var sampleRate = 44100.0
  private var inputChannelCount = 2
  private var configuredEncoding = C.ENCODING_PCM_16BIT
  private var lastFxMode = MoeKoeAudioFxState.FX_OFF

  private val laBufL = FloatArray(LA_SIZE)
  private val laBufR = FloatArray(LA_SIZE)
  private var laIdx = 0
  private var laGain = 1.0f

  private val bassShelf = Biquad()
  private val vocalPeak = Biquad()
  private val crispAir = Biquad()

  private fun mkClamp(v: Float): Float {
    if (!v.isFinite()) return 0f
    if (v > 0.99f) return 0.99f
    if (v < -0.99f) return -0.99f
    return v
  }

  private fun mkSoftLimit(v: Float): Float {
    if (!v.isFinite()) return 0f
    return tanh((v * 0.90f).toDouble()).toFloat()
  }

  private fun mkUnityLimit(v: Float): Float {
    if (!v.isFinite()) return 0f
    val a = abs(v)
    if (a <= 0.78f) return v
    val excess = (a - 0.78f).toDouble()
    val limited = (0.78 + 0.20 * tanh(excess / 0.20)).toFloat()
    return if (v < 0f) -limited else limited
  }

  private fun mkReadFracDelay(buf: FloatArray, writeIdx: Int, delaySamplesRaw: Float): Float {
    var delaySamples = delaySamplesRaw
    if (delaySamples < 0f) delaySamples = 0f
    val maxDelay = (ITD_BUF_SIZE - 2).toFloat()
    if (delaySamples > maxDelay) delaySamples = maxDelay
    val d0 = delaySamples.toInt()
    val frac = delaySamples - d0.toFloat()
    val idx0 = (writeIdx - d0 + ITD_BUF_SIZE) and ITD_BUF_MASK
    val idx1 = (writeIdx - d0 - 1 + ITD_BUF_SIZE) and ITD_BUF_MASK
    return buf[idx0] * (1f - frac) + buf[idx1] * frac
  }

  private fun resetDspState() {
    delayL.fill(0f)
    delayR.fill(0f)
    delayWriteIdx = 0
    itdBufL.fill(0f)
    itdBufR.fill(0f)
    itdWriteIdx = 0
    for (k in 0 until 4) {
      fdnBuf[k].fill(0f)
      fdnIdx[k] = 0
      fdnLp[k] = 0f
    }
    for (s in 0 until 2) {
      apBufL[s].fill(0f)
      apBufR[s].fill(0f)
      apIdxL[s] = 0
      apIdxR[s] = 0
    }
    panPhase = 0.0
    headShadowL = 0f
    headShadowR = 0f
    revHpPrevL = 0f
    revHpPrevR = 0f
    laBufL.fill(0f)
    laBufR.fill(0f)
    laIdx = 0
    laGain = 1.0f
    bassShelf.resetState()
    vocalPeak.resetState()
    crispAir.resetState()
  }

  override fun onConfigure(inputAudioFormat: AudioFormat): AudioFormat {
    if ((inputAudioFormat.channelCount != 1 && inputAudioFormat.channelCount != 2) ||
      (inputAudioFormat.encoding != C.ENCODING_PCM_16BIT &&
        inputAudioFormat.encoding != C.ENCODING_PCM_FLOAT)
    ) {
      return AudioFormat.NOT_SET
    }

    sampleRate = if (inputAudioFormat.sampleRate > 0) inputAudioFormat.sampleRate.toDouble() else 44100.0
    inputChannelCount = inputAudioFormat.channelCount
    configuredEncoding = inputAudioFormat.encoding
    bassShelf.setupLowShelf(sampleRate, 135.0, 7.0)
    vocalPeak.setupPeaking(sampleRate, 2400.0, 0.9, 5.5)
    crispAir.setupHighShelf(sampleRate, 6000.0, 3.0)
    resetDspState()
    return if (inputChannelCount == 1) {
      AudioFormat(inputAudioFormat.sampleRate, 2, inputAudioFormat.encoding)
    } else {
      inputAudioFormat
    }
  }

  override fun onFlush(streamMetadata: StreamMetadata) {
    resetDspState()
  }

  override fun onReset() {
    resetDspState()
  }

  override fun queueInput(inputBuffer: ByteBuffer) {
    val remaining = inputBuffer.remaining()
    if (remaining <= 0) {
      return
    }

    val fxMode = MoeKoeAudioFxState.getEffectMode()
    if (fxMode != lastFxMode) {
      resetDspState()
      lastFxMode = fxMode
    }

    val isFloat = configuredEncoding == C.ENCODING_PCM_FLOAT
    val bytesPerSample = if (isFloat) 4 else 2
    val bytesPerInFrame = bytesPerSample * inputChannelCount
    val bytesPerOutFrame = bytesPerSample * 2
    val frames = remaining / bytesPerInFrame
    if (frames <= 0) {
      return
    }

    if (fxMode == MoeKoeAudioFxState.FX_OFF) {
      if (inputChannelCount == 2) {
        val bytesToCopy = frames * bytesPerInFrame
        val out = replaceOutputBuffer(bytesToCopy)
        if (bytesToCopy == remaining) {
          out.put(inputBuffer)
        } else {
          val slice = inputBuffer.slice()
          slice.limit(bytesToCopy)
          out.put(slice)
          inputBuffer.position(inputBuffer.position() + bytesToCopy)
        }
        out.flip()
        return
      }

      val out = replaceOutputBuffer(frames * bytesPerOutFrame)
      for (i in 0 until frames) {
        if (isFloat) {
          val s = inputBuffer.getFloat()
          out.putFloat(s)
          out.putFloat(s)
        } else {
          val s = inputBuffer.getShort()
          out.putShort(s)
          out.putShort(s)
        }
      }
      out.flip()
      return
    }

    val out = replaceOutputBuffer(frames * bytesPerOutFrame)

    val sr = if (sampleRate > 0.0) sampleRate else 44100.0
    val phaseInc = (2.0 * PI / 9.0) / sr
    val maxItdSamples = (sr * 0.00060).toFloat()
    val d1 = minOf((sr * 0.023).toInt(), REVERB_BUF_SIZE - 1)
    val d2 = minOf((sr * 0.053).toInt(), REVERB_BUF_SIZE - 1)
    val d3 = minOf((sr * 0.097).toInt(), REVERB_BUF_SIZE - 1)

    val er1L = minOf((sr * 0.0268).toInt(), REVERB_BUF_SIZE - 1)
    val er1R = minOf((sr * 0.0281).toInt(), REVERB_BUF_SIZE - 1)
    val er2L = minOf((sr * 0.0399).toInt(), REVERB_BUF_SIZE - 1)
    val er2R = minOf((sr * 0.0417).toInt(), REVERB_BUF_SIZE - 1)
    val er3L = minOf((sr * 0.0563).toInt(), REVERB_BUF_SIZE - 1)
    val er3R = minOf((sr * 0.0591).toInt(), REVERB_BUF_SIZE - 1)

    fdnLen[0] = (sr * 0.0313).toInt().coerceIn(64, FDN_BUF_SIZE - 1)
    fdnLen[1] = (sr * 0.0379).toInt().coerceIn(64, FDN_BUF_SIZE - 1)
    fdnLen[2] = (sr * 0.0467).toInt().coerceIn(64, FDN_BUF_SIZE - 1)
    fdnLen[3] = (sr * 0.0571).toInt().coerceIn(64, FDN_BUF_SIZE - 1)
    for (k in 0 until 4) {
      if (fdnIdx[k] < 0 || fdnIdx[k] >= fdnLen[k]) {
        fdnIdx[k] = 0
      }
    }

    apLenL[0] = (sr * 0.0047).toInt().coerceIn(16, AP_BUF_SIZE - 1)
    apLenL[1] = (sr * 0.0083).toInt().coerceIn(16, AP_BUF_SIZE - 1)
    apLenR[0] = (sr * 0.0053).toInt().coerceIn(16, AP_BUF_SIZE - 1)
    apLenR[1] = (sr * 0.0091).toInt().coerceIn(16, AP_BUF_SIZE - 1)
    for (s in 0 until 2) {
      if (apIdxL[s] < 0 || apIdxL[s] >= apLenL[s]) apIdxL[s] = 0
      if (apIdxR[s] < 0 || apIdxR[s] >= apLenR[s]) apIdxR[s] = 0
    }

    for (i in 0 until frames) {
      var l: Float
      var r: Float
      if (inputChannelCount == 1) {
        val s = if (isFloat) inputBuffer.getFloat() else inputBuffer.getShort() / 32768.0f
        l = s
        r = s
      } else {
        l = if (isFloat) inputBuffer.getFloat() else inputBuffer.getShort() / 32768.0f
        r = if (isFloat) inputBuffer.getFloat() else inputBuffer.getShort() / 32768.0f
      }
      if (!l.isFinite()) l = 0f
      if (!r.isFinite()) r = 0f

      // 1-pole high-pass (~450Hz) for reverb buffer so spatial reflections stay airy, never muddy
      val hpL = l - revHpPrevL
      revHpPrevL += 0.06f * hpL
      val hpR = r - revHpPrevR
      revHpPrevR += 0.06f * hpR

      val wIdx = delayWriteIdx
      delayL[wIdx] = hpL
      delayR[wIdx] = hpR

      when (fxMode) {
        MoeKoeAudioFxState.FX_8D -> {
          val theta = panPhase.toFloat()
          panPhase += phaseInc
          if (panPhase >= 2.0 * PI) panPhase -= 2.0 * PI

          val azSin = sin(theta.toDouble()).toFloat()
          val azCos = cos(theta.toDouble()).toFloat()

          // 1. 立体声增强底座：保持人声清晰与宽阔声场，避免单侧发闷
          val mid = (l + r) * 0.5f
          val side = (l - r) * 0.5f
          val wideL = mid + side * 1.40f
          val wideR = mid - side * 1.40f

          // 2. 音乐级双耳旋转（0.45ms ITD + 克制声压差 + 柔和头影）
          val iw = itdWriteIdx
          itdBufL[iw] = wideL
          itdBufR[iw] = wideR

          val itdMax = (sr * 0.00045).toFloat()
          val itdL = if (azSin > 0f) azSin * itdMax else 0f
          val itdR = if (azSin < 0f) (-azSin) * itdMax else 0f
          val earL = mkReadFracDelay(itdBufL, iw, itdL)
          val earR = mkReadFracDelay(itdBufR, iw, itdR)
          itdWriteIdx = (iw + 1) and ITD_BUF_MASK

          val angle = (azSin + 1f) * (PI * 0.25).toFloat()
          val gL = 0.42f + 0.64f * cos(angle.toDouble()).toFloat()
          val gR = 0.42f + 0.64f * sin(angle.toDouble()).toFloat()

          val alphaL = 0.97f - 0.29f * max(0f, azSin)
          val alphaR = 0.97f - 0.29f * max(0f, -azSin)
          headShadowL += alphaL * (earL - headShadowL)
          headShadowR += alphaR * (earR - headShadowR)

          val dryL = headShadowL * gL * 0.92f
          val dryR = headShadowR * gR * 0.92f

          // 3. 复用立体声增强同款 All-Pass + 4路 FDN 空间混响，前后纵深随 azCos 平滑变化
          val e1L = (wIdx - er1L + REVERB_BUF_SIZE) and REVERB_BUF_MASK
          val e1R = (wIdx - er1R + REVERB_BUF_SIZE) and REVERB_BUF_MASK
          val e2L = (wIdx - er2L + REVERB_BUF_SIZE) and REVERB_BUF_MASK
          val e2R = (wIdx - er2R + REVERB_BUF_SIZE) and REVERB_BUF_MASK
          val e3L = (wIdx - er3L + REVERB_BUF_SIZE) and REVERB_BUF_MASK
          val e3R = (wIdx - er3R + REVERB_BUF_SIZE) and REVERB_BUF_MASK

          var dL = delayL[e1L]
          for (s in 0 until 2) {
            val ai = apIdxL[s]
            val bufOut = apBufL[s][ai]
            val apIn = dL + 0.52f * bufOut
            apBufL[s][ai] = mkClamp(apIn)
            dL = bufOut - 0.52f * apIn
            val nextAi = ai + 1
            apIdxL[s] = if (nextAi >= apLenL[s]) 0 else nextAi
          }
          var dR = delayR[e1R]
          for (s in 0 until 2) {
            val ai = apIdxR[s]
            val bufOut = apBufR[s][ai]
            val apIn = dR + 0.52f * bufOut
            apBufR[s][ai] = mkClamp(apIn)
            dR = bufOut - 0.52f * apIn
            val nextAi = ai + 1
            apIdxR[s] = if (nextAi >= apLenR[s]) 0 else nextAi
          }

          val erL = 0.50f * dL - 0.36f * delayR[e2L] + 0.24f * delayL[e3L]
          val erR = 0.50f * dR + 0.36f * delayL[e2R] - 0.24f * delayR[e3R]

          var f0 = fdnBuf[0][fdnIdx[0]]
          var f1 = fdnBuf[1][fdnIdx[1]]
          var f2 = fdnBuf[2][fdnIdx[2]]
          var f3 = fdnBuf[3][fdnIdx[3]]
          fdnLp[0] += 0.74f * (f0 - fdnLp[0]); f0 = fdnLp[0]
          fdnLp[1] += 0.74f * (f1 - fdnLp[1]); f1 = fdnLp[1]
          fdnLp[2] += 0.74f * (f2 - fdnLp[2]); f2 = fdnLp[2]
          fdnLp[3] += 0.74f * (f3 - fdnLp[3]); f3 = fdnLp[3]

          val hGain = 0.425f
          fdnBuf[0][fdnIdx[0]] = mkClamp((f0 + f1 + f2 + f3) * hGain + dL * 0.58f)
          fdnBuf[1][fdnIdx[1]] = mkClamp((f0 - f1 + f2 - f3) * hGain + dR * 0.58f)
          fdnBuf[2][fdnIdx[2]] = mkClamp((f0 + f1 - f2 - f3) * hGain - dL * 0.58f)
          fdnBuf[3][fdnIdx[3]] = mkClamp((f0 - f1 - f2 + f3) * hGain + dR * 0.58f)
          for (k in 0 until 4) {
            val nextIdx = fdnIdx[k] + 1
            fdnIdx[k] = if (nextIdx >= fdnLen[k]) 0 else nextIdx
          }

          val tailL = 0.45f * (f0 - f2) + 0.26f * (f1 + f3)
          val tailR = 0.45f * (f1 + f3) - 0.26f * (f0 - f2)
          val backAmt = max(0f, -azCos)
          val wetScale = 0.55f + 0.45f * backAmt
          val wetL = (erL * 0.28f + tailL * 0.52f) * wetScale
          val wetR = (erR * 0.28f + tailR * 0.52f) * wetScale

          // 4. 空气感提亮 + 128 样本前瞻限幅器
          crispAir.processSample(dryL + wetL, dryR + wetR)
          val inLimL = crispAir.procL * 0.95f
          val inLimR = crispAir.procR * 0.95f
          val peak = max(abs(inLimL), abs(inLimR))
          val targetGain = if (peak > 0.90f) 0.90f / peak else 1.0f
          laGain += (if (targetGain < laGain) 0.18f else 0.0025f) * (targetGain - laGain)
          val dl = laBufL[laIdx]
          val dr = laBufR[laIdx]
          laBufL[laIdx] = inLimL
          laBufR[laIdx] = inLimR
          laIdx = (laIdx + 1) and LA_MASK
          l = mkClamp(dl * laGain)
          r = mkClamp(dr * laGain)
        }
        MoeKoeAudioFxState.FX_3D -> {
          val mid = (l + r) * 0.5f
          val side = (l - r) * 0.5f
          val rIdx1 = (wIdx - d1 + REVERB_BUF_SIZE) and REVERB_BUF_MASK
          val rIdx2 = (wIdx - d2 + REVERB_BUF_SIZE) and REVERB_BUF_MASK
          val airL = 0.10f * delayR[rIdx1] + 0.06f * delayL[rIdx2]
          val airR = 0.10f * delayL[rIdx1] + 0.06f * delayR[rIdx2]
          l = mid * 0.96f + side * 1.75f + airL
          r = mid * 0.96f - side * 1.75f + airR
          crispAir.processSample(l, r)
          l = mkSoftLimit(crispAir.procL * 0.88f)
          r = mkSoftLimit(crispAir.procR * 0.88f)
        }
        MoeKoeAudioFxState.FX_STEREO -> {
          val e1L = (wIdx - er1L + REVERB_BUF_SIZE) and REVERB_BUF_MASK
          val e1R = (wIdx - er1R + REVERB_BUF_SIZE) and REVERB_BUF_MASK
          val e2L = (wIdx - er2L + REVERB_BUF_SIZE) and REVERB_BUF_MASK
          val e2R = (wIdx - er2R + REVERB_BUF_SIZE) and REVERB_BUF_MASK
          val e3L = (wIdx - er3L + REVERB_BUF_SIZE) and REVERB_BUF_MASK
          val e3R = (wIdx - er3R + REVERB_BUF_SIZE) and REVERB_BUF_MASK

          var dL = delayL[e1L]
          for (s in 0 until 2) {
            val ai = apIdxL[s]
            val bufOut = apBufL[s][ai]
            val apIn = dL + 0.52f * bufOut
            apBufL[s][ai] = mkClamp(apIn)
            dL = bufOut - 0.52f * apIn
            val nextAi = ai + 1
            apIdxL[s] = if (nextAi >= apLenL[s]) 0 else nextAi
          }
          var dR = delayR[e1R]
          for (s in 0 until 2) {
            val ai = apIdxR[s]
            val bufOut = apBufR[s][ai]
            val apIn = dR + 0.52f * bufOut
            apBufR[s][ai] = mkClamp(apIn)
            dR = bufOut - 0.52f * apIn
            val nextAi = ai + 1
            apIdxR[s] = if (nextAi >= apLenR[s]) 0 else nextAi
          }

          val erL = 0.50f * dL - 0.36f * delayR[e2L] + 0.24f * delayL[e3L]
          val erR = 0.50f * dR + 0.36f * delayL[e2R] - 0.24f * delayR[e3R]

          var f0 = fdnBuf[0][fdnIdx[0]]
          var f1 = fdnBuf[1][fdnIdx[1]]
          var f2 = fdnBuf[2][fdnIdx[2]]
          var f3 = fdnBuf[3][fdnIdx[3]]
          fdnLp[0] += 0.74f * (f0 - fdnLp[0]); f0 = fdnLp[0]
          fdnLp[1] += 0.74f * (f1 - fdnLp[1]); f1 = fdnLp[1]
          fdnLp[2] += 0.74f * (f2 - fdnLp[2]); f2 = fdnLp[2]
          fdnLp[3] += 0.74f * (f3 - fdnLp[3]); f3 = fdnLp[3]

          val hGain = 0.425f
          val t0 = (f0 + f1 + f2 + f3) * hGain
          val t1 = (f0 - f1 + f2 - f3) * hGain
          val t2 = (f0 + f1 - f2 - f3) * hGain
          val t3 = (f0 - f1 - f2 + f3) * hGain

          fdnBuf[0][fdnIdx[0]] = mkClamp(t0 + dL * 0.58f)
          fdnBuf[1][fdnIdx[1]] = mkClamp(t1 + dR * 0.58f)
          fdnBuf[2][fdnIdx[2]] = mkClamp(t2 - dL * 0.58f)
          fdnBuf[3][fdnIdx[3]] = mkClamp(t3 + dR * 0.58f)
          for (k in 0 until 4) {
            val nextIdx = fdnIdx[k] + 1
            fdnIdx[k] = if (nextIdx >= fdnLen[k]) 0 else nextIdx
          }

          val tailL = 0.45f * (f0 - f2) + 0.26f * (f1 + f3)
          val tailR = 0.45f * (f1 + f3) - 0.26f * (f0 - f2)

          val mid = (l + r) * 0.5f
          val side = (l - r) * 0.5f
          val dryL = mid + side * 1.50f
          val dryR = mid - side * 1.50f

          val wetL = erL * 0.42f + tailL * 0.80f
          val wetR = erR * 0.42f + tailR * 0.80f

          crispAir.processSample(dryL + wetL, dryR + wetR)
          l = mkUnityLimit(crispAir.procL * 0.96f)
          r = mkUnityLimit(crispAir.procR * 0.96f)
        }
        MoeKoeAudioFxState.FX_BASS -> {
          bassShelf.processSample(l * 0.76f, r * 0.76f)
          l = mkClamp(bassShelf.procL)
          r = mkClamp(bassShelf.procR)
        }
        MoeKoeAudioFxState.FX_VOCAL -> {
          vocalPeak.processSample(l * 0.85f, r * 0.85f)
          l = mkClamp(vocalPeak.procL)
          r = mkClamp(vocalPeak.procR)
        }
        MoeKoeAudioFxState.FX_LIVE -> {
          val rIdx1 = (wIdx - d1 + REVERB_BUF_SIZE) and REVERB_BUF_MASK
          val rIdx2 = (wIdx - d2 + REVERB_BUF_SIZE) and REVERB_BUF_MASK
          val rIdx3 = (wIdx - d3 + REVERB_BUF_SIZE) and REVERB_BUF_MASK
          val wetL = 0.22f * delayL[rIdx1] + 0.16f * delayR[rIdx2] + 0.11f * delayL[rIdx3]
          val wetR = 0.22f * delayR[rIdx1] + 0.16f * delayL[rIdx2] + 0.11f * delayR[rIdx3]
          val mid = (l + r) * 0.5f
          val side = (l - r) * 0.5f
          l = mkSoftLimit((mid * 0.88f + side * 1.35f) + wetL)
          r = mkSoftLimit((mid * 0.88f - side * 1.35f) + wetR)
        }
      }

      delayWriteIdx = (wIdx + 1) and REVERB_BUF_MASK

      if (isFloat) {
        out.putFloat(l)
        out.putFloat(r)
      } else {
        val sL = (l * 32767.0f).toInt().coerceIn(-32768, 32767).toShort()
        val sR = (r * 32767.0f).toInt().coerceIn(-32768, 32767).toShort()
        out.putShort(sL)
        out.putShort(sR)
      }
    }

    out.flip()
  }
}
`;

fs.writeFileSync(processorKtPath, processorKt, "utf8");
console.log("[patch-android-audio-fx] Wrote MoeKoeAudioProcessor.kt");

// 2. Patch AudioPlayer.kt to attach MoeKoeAudioProcessor via DefaultRenderersFactory
const playerKtPath = path.join(androidDir, "AudioPlayer.kt");
let playerKt = fs.readFileSync(playerKtPath, "utf8");
if (!playerKt.includes("MoeKoeAudioProcessor")) {
  playerKt = mustReplace(
    playerKt,
    "import androidx.media3.exoplayer.DefaultLoadControl\nimport androidx.media3.exoplayer.ExoPlayer",
    `import androidx.media3.common.audio.AudioProcessor
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.DefaultAudioSink`,
    "AudioPlayer.kt imports"
  );
  playerKt = mustReplace(
    playerKt,
    `  player = ExoPlayer.Builder(context)`,
    `  player = ExoPlayer.Builder(
    context,
    object : DefaultRenderersFactory(context) {
      override fun buildAudioSink(
        sinkContext: Context,
        enableFloatOutput: Boolean,
        enableAudioOutputPlaybackParams: Boolean
      ): AudioSink {
        return DefaultAudioSink.Builder(sinkContext)
          .setEnableFloatOutput(false)
          .setEnableAudioOutputPlaybackParameters(enableAudioOutputPlaybackParams)
          .setAudioProcessors(arrayOf<AudioProcessor>(MoeKoeAudioProcessor()))
          .build()
      }
    }
  )`,
    "AudioPlayer.kt ExoPlayer renderersFactory"
  );
  fs.writeFileSync(playerKtPath, playerKt, "utf8");
  console.log("[patch-android-audio-fx] Patched AudioPlayer.kt (renderersFactory)");
}
if (!playerKt.includes("setHandleAudioBecomingNoisy(true)")) {
  playerKt = mustReplace(
    playerKt,
    "    .setAudioAttributes(AudioAttributes.DEFAULT, false)",
    `    .setAudioAttributes(
      AudioAttributes.Builder()
        .setUsage(C.USAGE_MEDIA)
        .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
        .build(),
      false
    )
    .setHandleAudioBecomingNoisy(true)`,
    "AudioPlayer.kt becomingNoisy and media AudioAttributes"
  );
  fs.writeFileSync(playerKtPath, playerKt, "utf8");
  console.log("[patch-android-audio-fx] Patched AudioPlayer.kt (becomingNoisy)");
}

// 3. Patch AudioModule.kt to expose module-level setAudioEffectMode & full music audio focus
const moduleKtPath = path.join(androidDir, "AudioModule.kt");
let moduleKt = fs.readFileSync(moduleKtPath, "utf8");
if (!moduleKt.includes('Function("setAudioEffectMode")')) {
  moduleKt = mustReplace(
    moduleKt,
    "    Class(AudioPlayer::class) {",
    `    Function("setAudioEffectMode") { mode: String ->
      MoeKoeAudioFxState.setEffectMode(mode)
    }

    Class(AudioPlayer::class) {`,
    "AudioModule.kt setAudioEffectMode"
  );
  fs.writeFileSync(moduleKtPath, moduleKt, "utf8");
  console.log("[patch-android-audio-fx] Patched AudioModule.kt (setAudioEffectMode)");
}
if (!moduleKt.includes("setUsage(AudioAttributes.USAGE_MEDIA)")) {
  moduleKt = mustReplace(
    moduleKt,
    `      val requestType = interruptionMode?.let {
        if (it == InterruptionMode.DO_NOT_MIX) {
          AudioManager.AUDIOFOCUS_GAIN_TRANSIENT
        } else {
          AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK
        }
      } ?: AudioManager.AUDIOFOCUS_GAIN_TRANSIENT
      audioFocusRequest = AudioFocusRequest.Builder(requestType).run {
        setAudioAttributes(
          AudioAttributes.Builder()
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build()
        )`,
    `      val requestType = interruptionMode?.let {
        if (it == InterruptionMode.DO_NOT_MIX) {
          AudioManager.AUDIOFOCUS_GAIN
        } else {
          AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK
        }
      } ?: AudioManager.AUDIOFOCUS_GAIN
      audioFocusRequest = AudioFocusRequest.Builder(requestType).run {
        setAudioAttributes(
          AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build()
        )`,
    "AudioModule.kt requestAudioFocus API >= 26"
  );
  moduleKt = mustReplace(
    moduleKt,
    `      val requestType = if (interruptionMode == InterruptionMode.DO_NOT_MIX) {
        AudioManager.AUDIOFOCUS_GAIN_TRANSIENT
      } else {
        AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK
      }`,
    `      val requestType = if (interruptionMode == InterruptionMode.DO_NOT_MIX) {
        AudioManager.AUDIOFOCUS_GAIN
      } else {
        AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK
      }`,
    "AudioModule.kt requestAudioFocus legacy"
  );
  moduleKt = mustReplace(
    moduleKt,
    "      allowsBackgroundRecording = mode.allowsBackgroundRecording",
    `      allowsBackgroundRecording = mode.allowsBackgroundRecording

      if (interruptionMode == InterruptionMode.MIX_WITH_OTHERS) {
        releaseAudioFocus()
      } else {
        runOnMain {
          if (allPlayables.any { it.isPlaying }) {
            requestAudioFocus()
          }
        }
      }`,
    "AudioModule.kt setAudioModeAsync focus sync"
  );
  fs.writeFileSync(moduleKtPath, moduleKt, "utf8");
  console.log("[patch-android-audio-fx] Patched AudioModule.kt (audio focus)");
}
