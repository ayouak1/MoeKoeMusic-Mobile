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
import android.util.Base64
import java.nio.ByteBuffer
import java.nio.ByteOrder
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
    private const val HRTF_AZIMUTHS = 37
    private const val HRTF_TAPS = 128
    private const val HRTF_BLOCK = 256
    private const val HRTF_FFT = 512
    private const val LA_SIZE = 128
    private const val LA_MASK = LA_SIZE - 1

    private const val KEMAR_B64 = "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"

    private var kemarReady = false
    private val bitRev = IntArray(HRTF_FFT)
    private val cosTable = FloatArray(HRTF_FFT / 2)
    private val sinTable = FloatArray(HRTF_FFT / 2)
    private val hrtfSpecLRe = Array(HRTF_AZIMUTHS) { FloatArray(HRTF_FFT) }
    private val hrtfSpecLIm = Array(HRTF_AZIMUTHS) { FloatArray(HRTF_FFT) }
    private val hrtfSpecRRe = Array(HRTF_AZIMUTHS) { FloatArray(HRTF_FFT) }
    private val hrtfSpecRIm = Array(HRTF_AZIMUTHS) { FloatArray(HRTF_FFT) }

    @Synchronized
    private fun ensureKemarInit() {
      if (kemarReady) return
      for (i in 0 until HRTF_FFT) {
        var x = i
        var r = 0
        for (b in 0 until 9) {
          r = (r shl 1) or (x and 1)
          x = x ushr 1
        }
        bitRev[i] = r
      }
      for (i in 0 until HRTF_FFT / 2) {
        val angle = 2.0 * PI * i / HRTF_FFT
        cosTable[i] = cos(angle).toFloat()
        sinTable[i] = sin(angle).toFloat()
      }
      val raw = Base64.decode(KEMAR_B64, Base64.DEFAULT)
      val bb = ByteBuffer.wrap(raw).order(ByteOrder.LITTLE_ENDIAN)
      for (a in 0 until HRTF_AZIMUTHS) {
        val lRe = hrtfSpecLRe[a]
        val lIm = hrtfSpecLIm[a]
        val rRe = hrtfSpecRRe[a]
        val rIm = hrtfSpecRIm[a]
        for (t in 0 until HRTF_TAPS) {
          lRe[t] = bb.getShort().toFloat() / 32768.0f
        }
        for (t in 0 until HRTF_TAPS) {
          rRe[t] = bb.getShort().toFloat() / 32768.0f
        }
        fft512(lRe, lIm, false)
        fft512(rRe, rIm, false)
      }
      kemarReady = true
    }

    private fun fft512(re: FloatArray, im: FloatArray, inverse: Boolean) {
      for (i in 0 until HRTF_FFT) {
        val j = bitRev[i]
        if (i < j) {
          val tr = re[i]; re[i] = re[j]; re[j] = tr
          val ti = im[i]; im[i] = im[j]; im[j] = ti
        }
      }
      var len = 2
      while (len <= HRTF_FFT) {
        val half = len shr 1
        val step = HRTF_FFT / len
        var i = 0
        while (i < HRTF_FFT) {
          var idx = 0
          for (j in 0 until half) {
            val c = cosTable[idx]
            val s = if (inverse) sinTable[idx] else -sinTable[idx]
            val uRe = re[i + j]
            val uIm = im[i + j]
            val vRe = re[i + j + half] * c - im[i + j + half] * s
            val vIm = re[i + j + half] * s + im[i + j + half] * c
            re[i + j] = uRe + vRe
            im[i + j] = uIm + vIm
            re[i + j + half] = uRe - vRe
            im[i + j + half] = uIm - vIm
            idx += step
          }
          i += len
        }
        len = len shl 1
      }
      if (inverse) {
        val invN = 1.0f / HRTF_FFT
        for (i in 0 until HRTF_FFT) {
          re[i] *= invN
          im[i] *= invN
        }
      }
    }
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

  private val hrtfIn = FloatArray(HRTF_BLOCK)
  private val hrtfSideIn = FloatArray(HRTF_BLOCK)
  private val hrtfSideOut = FloatArray(HRTF_BLOCK)
  private val hrtfOutL = FloatArray(HRTF_BLOCK)
  private val hrtfOutR = FloatArray(HRTF_BLOCK)
  private val hrtfTailL = FloatArray(HRTF_BLOCK)
  private val hrtfTailR = FloatArray(HRTF_BLOCK)
  private var hrtfPos = 0
  private val fftRe = FloatArray(HRTF_FFT)
  private val fftIm = FloatArray(HRTF_FFT)
  private val specLRe = FloatArray(HRTF_FFT)
  private val specLIm = FloatArray(HRTF_FFT)
  private val specRRe = FloatArray(HRTF_FFT)
  private val specRIm = FloatArray(HRTF_FFT)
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
    hrtfIn.fill(0f)
    hrtfSideIn.fill(0f)
    hrtfSideOut.fill(0f)
    hrtfOutL.fill(0f)
    hrtfOutR.fill(0f)
    hrtfTailL.fill(0f)
    hrtfTailR.fill(0f)
    hrtfPos = 0
    laBufL.fill(0f)
    laBufR.fill(0f)
    laIdx = 0
    laGain = 1.0f
    bassShelf.resetState()
    vocalPeak.resetState()
    crispAir.resetState()
  }

  private fun processHrtfBlock(sr: Double) {
    ensureKemarInit()
    for (i in 0 until HRTF_BLOCK) {
      fftRe[i] = hrtfIn[i]
      fftIm[i] = 0f
      hrtfSideOut[i] = hrtfSideIn[i]
    }
    for (i in HRTF_BLOCK until HRTF_FFT) {
      fftRe[i] = 0f
      fftIm[i] = 0f
    }
    fft512(fftRe, fftIm, false)

    val phaseIncBlock = (2.0 * PI / 9.0) * HRTF_BLOCK / sr
    val azRad = panPhase
    panPhase += phaseIncBlock
    if (panPhase >= 2.0 * PI) panPhase -= 2.0 * PI

    var azDeg = (azRad * 180.0 / PI) % 360.0
    if (azDeg < 0.0) azDeg += 360.0
    val swapLR = azDeg > 180.0
    val symDeg = if (swapLR) 360.0 - azDeg else azDeg
    val fIdx = symDeg / 5.0
    val i0 = fIdx.toInt().coerceIn(0, HRTF_AZIMUTHS - 2)
    val i1 = i0 + 1
    val frac = (fIdx - i0).toFloat()
    val invFrac = 1.0f - frac

    val l0Re = hrtfSpecLRe[i0]; val l0Im = hrtfSpecLIm[i0]
    val l1Re = hrtfSpecLRe[i1]; val l1Im = hrtfSpecLIm[i1]
    val r0Re = hrtfSpecRRe[i0]; val r0Im = hrtfSpecRIm[i0]
    val r1Re = hrtfSpecRRe[i1]; val r1Im = hrtfSpecRIm[i1]

    for (k in 0 until HRTF_FFT) {
      val inRe = fftRe[k]
      val inIm = fftIm[k]
      val hLRe = l0Re[k] * invFrac + l1Re[k] * frac
      val hLIm = l0Im[k] * invFrac + l1Im[k] * frac
      val hRRe = r0Re[k] * invFrac + r1Re[k] * frac
      val hRIm = r0Im[k] * invFrac + r1Im[k] * frac

      specLRe[k] = inRe * hLRe - inIm * hLIm
      specLIm[k] = inRe * hLIm + inIm * hLRe
      specRRe[k] = inRe * hRRe - inIm * hRIm
      specRIm[k] = inRe * hRIm + inIm * hRRe
    }

    fft512(specLRe, specLIm, true)
    fft512(specRRe, specRIm, true)

    for (i in 0 until HRTF_BLOCK) {
      val oL = (specLRe[i] + hrtfTailL[i]) * 0.55f
      val oR = (specRRe[i] + hrtfTailR[i]) * 0.55f
      if (swapLR) {
        hrtfOutL[i] = oR
        hrtfOutR[i] = oL
      } else {
        hrtfOutL[i] = oL
        hrtfOutR[i] = oR
      }
      hrtfTailL[i] = specLRe[i + HRTF_BLOCK]
      hrtfTailR[i] = specRRe[i + HRTF_BLOCK]
    }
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
          val mono = (l + r) * 0.7071f
          val side = (l - r) * 0.5f
          hrtfIn[hrtfPos] = mono
          hrtfSideIn[hrtfPos] = side
          val rotL = hrtfOutL[hrtfPos]
          val rotR = hrtfOutR[hrtfPos]
          val sideOut = hrtfSideOut[hrtfPos]
          hrtfPos += 1
          if (hrtfPos >= HRTF_BLOCK) {
            processHrtfBlock(sr)
            hrtfPos = 0
          }

          val dryL = rotL + sideOut * 0.16f
          val dryR = rotR - sideOut * 0.16f

          val e1L = (wIdx - er1L + REVERB_BUF_SIZE) and REVERB_BUF_MASK
          val e1R = (wIdx - er1R + REVERB_BUF_SIZE) and REVERB_BUF_MASK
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

          var f0 = fdnBuf[0][fdnIdx[0]]
          var f1 = fdnBuf[1][fdnIdx[1]]
          var f2 = fdnBuf[2][fdnIdx[2]]
          var f3 = fdnBuf[3][fdnIdx[3]]
          fdnLp[0] += 0.74f * (f0 - fdnLp[0]); f0 = fdnLp[0]
          fdnLp[1] += 0.74f * (f1 - fdnLp[1]); f1 = fdnLp[1]
          fdnLp[2] += 0.74f * (f2 - fdnLp[2]); f2 = fdnLp[2]
          fdnLp[3] += 0.74f * (f3 - fdnLp[3]); f3 = fdnLp[3]

          val hGain = 0.425f
          fdnBuf[0][fdnIdx[0]] = mkClamp((f0 + f1 + f2 + f3) * hGain + dL * 0.55f)
          fdnBuf[1][fdnIdx[1]] = mkClamp((f0 - f1 + f2 - f3) * hGain + dR * 0.55f)
          fdnBuf[2][fdnIdx[2]] = mkClamp((f0 + f1 - f2 - f3) * hGain - dL * 0.55f)
          fdnBuf[3][fdnIdx[3]] = mkClamp((f0 - f1 - f2 + f3) * hGain + dR * 0.55f)
          for (k in 0 until 4) {
            val nextIdx = fdnIdx[k] + 1
            fdnIdx[k] = if (nextIdx >= fdnLen[k]) 0 else nextIdx
          }

          val backAmt = max(0f, -cos(panPhase).toFloat())
          val revScale = 0.22f + 0.14f * backAmt
          val tailL = 0.45f * (f0 - f2) + 0.26f * (f1 + f3)
          val tailR = 0.45f * (f1 + f3) - 0.26f * (f0 - f2)
          val wetL = (dL * 0.35f + tailL * 0.65f) * revScale
          val wetR = (dR * 0.35f + tailR * 0.65f) * revScale

          crispAir.processSample(dryL + wetL, dryR + wetR)
          val inLimL = crispAir.procL
          val inLimR = crispAir.procR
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
