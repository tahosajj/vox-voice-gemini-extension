/**
 * Microphone capture, live Web Audio waveform analyser, PCM WAV encoder, and
 * audio payload validation/transcoding helpers for Chrome Side Panel voice input.
 */

const MIME_CANDIDATES = [
  { recorder: "audio/webm;codecs=opus", api: "audio/webm" },
  { recorder: "audio/webm", api: "audio/webm" },
  { recorder: "audio/ogg;codecs=opus", api: "audio/ogg" },
  { recorder: "audio/ogg", api: "audio/ogg" },
];

export const TARGET_SAMPLE_RATE = 16000;
export const MIN_RECORDING_DURATION_MS = 250;
// Base64 expands payloads by ~33%; 14 MB raw binary stays safely under Gemini's 20 MB request limit.
export const MAX_INLINE_AUDIO_BYTES = 14 * 1024 * 1024;
const MIN_WAV_DATA_BYTES = 320; // >= 10ms at 16 kHz 16-bit mono
const MIN_WEBM_BYTES = 600; // Chromium EBML + Tracks header without Opus frames is typically 200-500 bytes
const MIN_GENERIC_AUDIO_BYTES = 128;

export async function checkMicrophonePermission() {
  if (!navigator.permissions?.query) {
    return "unknown";
  }
  try {
    const status = await navigator.permissions.query({ name: "microphone" });
    return status.state; // "granted" | "prompt" | "denied"
  } catch {
    return "unknown";
  }
}

export function normalizeAudioMimeType(rawMime) {
  const base = String(rawMime || "audio/wav")
    .split(";")[0]
    .trim()
    .toLowerCase();

  const supported = new Set([
    "audio/wav",
    "audio/mp3",
    "audio/aiff",
    "audio/aac",
    "audio/ogg",
    "audio/flac",
    "audio/mpeg",
    "audio/m4a",
    "audio/l16",
    "audio/opus",
    "audio/alaw",
    "audio/mulaw",
    "audio/webm",
  ]);

  if (supported.has(base)) return base;
  if (base === "audio/x-wav" || base === "audio/wave" || base === "audio/vnd.wave") {
    return "audio/wav";
  }
  if (base === "audio/mp4" || base === "audio/x-m4a") return "audio/m4a";
  if (base === "video/webm") return "audio/webm";
  return "audio/wav";
}

export function sanitizeBase64Audio(input) {
  let raw = String(input || "").trim();
  const dataUrlMatch = /^data:[^;,]+(?:;[^,]+)*;base64,/i.exec(raw);
  if (dataUrlMatch) {
    raw = raw.slice(dataUrlMatch[0].length);
  }
  return raw.replace(/\s+/g, "");
}

export function decodeBase64ToBytes(base64) {
  const clean = sanitizeBase64Audio(base64);
  if (!clean || clean.length < 4 || clean.length % 4 === 1) {
    throw new Error("Recorded audio data is empty or invalid base64.");
  }

  if (typeof atob === "function") {
    const binStr = atob(clean);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) {
      bytes[i] = binStr.charCodeAt(i);
    }
    return bytes;
  }

  return new Uint8Array(Buffer.from(clean, "base64"));
}

export function encodeBytesToBase64(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    bytes = new Uint8Array(bytes || 0);
  }
  if (typeof btoa === "function") {
    const CHUNK = 0x2000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += CHUNK) {
      const sub = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
      parts.push(String.fromCharCode(...sub));
    }
    return btoa(parts.join(""));
  }
  return Buffer.from(bytes).toString("base64");
}

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = String(reader.result || "");
      const commaIdx = result.indexOf(",");
      if (commaIdx === -1) {
        reject(new Error("Failed to encode audio blob as base64."));
        return;
      }
      resolve(result.slice(commaIdx + 1));
    };
    reader.onerror = () => reject(reader.error || new Error("FileReader error."));
    reader.readAsDataURL(blob);
  });
}

export function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.floor((ms || 0) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function mergeFloat32Chunks(chunks) {
  if (!Array.isArray(chunks) || chunks.length === 0) {
    return new Float32Array(0);
  }
  let totalLength = 0;
  for (const chunk of chunks) {
    if (chunk && chunk.length) totalLength += chunk.length;
  }
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    if (!chunk || !chunk.length) continue;
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

export function downsampleFloat32(samples, inputRate, targetRate = TARGET_SAMPLE_RATE) {
  if (!(samples instanceof Float32Array) || samples.length === 0) {
    return new Float32Array(0);
  }
  const srcRate = Number(inputRate) || TARGET_SAMPLE_RATE;
  const dstRate = Number(targetRate) || TARGET_SAMPLE_RATE;
  if (srcRate <= dstRate) {
    return samples;
  }

  const ratio = srcRate / dstRate;
  const outLength = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Float32Array(outLength);

  let offsetBuffer = 0;
  for (let i = 0; i < outLength; i++) {
    const nextOffsetBuffer = Math.min(samples.length, Math.round((i + 1) * ratio));
    let accum = 0;
    let count = 0;
    for (let j = offsetBuffer; j < nextOffsetBuffer; j++) {
      accum += samples[j];
      count++;
    }
    out[i] = count > 0 ? accum / count : samples[Math.min(offsetBuffer, samples.length - 1)];
    offsetBuffer = nextOffsetBuffer;
  }

  return out;
}

export function encodeWavPcm16(samples, sampleRate = TARGET_SAMPLE_RATE) {
  const pcmSamples = samples instanceof Float32Array ? samples : new Float32Array(samples || 0);
  const rate = Math.max(8000, Math.round(Number(sampleRate) || TARGET_SAMPLE_RATE));
  const numChannels = 1;
  const bitsPerSample = 16;
  const blockAlign = numChannels * (bitsPerSample / 8);
  const byteRate = rate * blockAlign;
  const dataBytes = pcmSamples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk length
  view.setUint16(20, 1, true); // AudioFormat = 1 (linear PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);

  let pos = 44;
  for (let i = 0; i < pcmSamples.length; i++) {
    const s = Math.max(-1, Math.min(1, pcmSamples[i] || 0));
    const int16 = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    view.setInt16(pos, int16, true);
    pos += 2;
  }

  return new Uint8Array(buffer);
}

function readAscii(bytes, start, len) {
  let s = "";
  for (let i = 0; i < len && start + i < bytes.length; i++) {
    s += String.fromCharCode(bytes[start + i]);
  }
  return s;
}

/**
 * Verifies container headers and non-trivial media payload sizes before sending
 * audio bytes to Gemini so empty/header-only MediaRecorder blobs are caught locally.
 */
export function inspectAudioPayload(bytes, mimeType = "audio/wav") {
  if (!(bytes instanceof Uint8Array)) {
    bytes = new Uint8Array(bytes || 0);
  }
  if (bytes.length === 0) {
    return { valid: false, reason: "Audio payload is 0 bytes.", byteLength: 0, dataBytes: 0 };
  }

  const normMime = normalizeAudioMimeType(mimeType);

  if (normMime === "audio/wav") {
    if (bytes.length < 44) {
      return {
        valid: false,
        reason: "WAV header is incomplete.",
        byteLength: bytes.length,
        dataBytes: 0,
      };
    }
    if (readAscii(bytes, 0, 4) !== "RIFF" || readAscii(bytes, 8, 4) !== "WAVE") {
      return {
        valid: false,
        reason: "Audio is not a valid RIFF/WAVE file.",
        byteLength: bytes.length,
        dataBytes: 0,
      };
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 12;
    let foundFmt = false;
    let dataSize = 0;
    let dataOffset = 0;

    while (offset + 8 <= bytes.length) {
      const chunkId = readAscii(bytes, offset, 4);
      const chunkSize = view.getUint32(offset + 4, true);
      const payloadStart = offset + 8;

      if (chunkId === "fmt ") {
        foundFmt = true;
      } else if (chunkId === "data") {
        dataOffset = payloadStart;
        const available = Math.max(0, bytes.length - payloadStart);
        dataSize = chunkSize > 0 ? Math.min(chunkSize, available) : available;
        break;
      }

      const advance = chunkSize + (chunkSize % 2);
      if (advance <= 0 && chunkId !== "data") break;
      offset = payloadStart + advance;
    }

    if (!foundFmt || !dataOffset || dataSize < MIN_WAV_DATA_BYTES) {
      return {
        valid: false,
        reason: "Recorded WAV audio contains no speech frames.",
        byteLength: bytes.length,
        dataBytes: dataSize,
      };
    }

    return { valid: true, reason: "", byteLength: bytes.length, dataBytes: dataSize };
  }

  if (normMime === "audio/webm") {
    const hasEbml =
      bytes.length >= 4 &&
      bytes[0] === 0x1a &&
      bytes[1] === 0x45 &&
      bytes[2] === 0xdf &&
      bytes[3] === 0xa3;
    if (!hasEbml) {
      return {
        valid: false,
        reason: "WebM container header is missing or malformed.",
        byteLength: bytes.length,
        dataBytes: 0,
      };
    }
    if (bytes.length < MIN_WEBM_BYTES) {
      return {
        valid: false,
        reason: "WebM recording is too small to contain audio frames.",
        byteLength: bytes.length,
        dataBytes: 0,
      };
    }
    return { valid: true, reason: "", byteLength: bytes.length, dataBytes: bytes.length };
  }

  if (normMime === "audio/ogg") {
    if (readAscii(bytes, 0, 4) !== "OggS" || bytes.length < 256) {
      return {
        valid: false,
        reason: "Ogg recording is incomplete or empty.",
        byteLength: bytes.length,
        dataBytes: 0,
      };
    }
    return { valid: true, reason: "", byteLength: bytes.length, dataBytes: bytes.length };
  }

  if (bytes.length < MIN_GENERIC_AUDIO_BYTES) {
    return {
      valid: false,
      reason: "Audio clip is too short or empty.",
      byteLength: bytes.length,
      dataBytes: 0,
    };
  }

  return { valid: true, reason: "", byteLength: bytes.length, dataBytes: bytes.length };
}

export function transcodeAudioBufferToWav(audioBuffer, targetRate = TARGET_SAMPLE_RATE) {
  if (!audioBuffer || !audioBuffer.length || !audioBuffer.numberOfChannels) {
    throw new Error("Decoded audio buffer has no audio channels or frames.");
  }

  const length = audioBuffer.length;
  const numChannels = audioBuffer.numberOfChannels;
  const mono = new Float32Array(length);

  if (numChannels === 1) {
    mono.set(audioBuffer.getChannelData(0));
  } else {
    for (let c = 0; c < numChannels; c++) {
      const chData = audioBuffer.getChannelData(c);
      for (let i = 0; i < length; i++) {
        mono[i] += chData[i] / numChannels;
      }
    }
  }

  const srcRate = audioBuffer.sampleRate || targetRate;
  const outRate = srcRate > targetRate ? targetRate : Math.max(8000, Math.round(srcRate));
  const finalSamples = srcRate > targetRate ? downsampleFloat32(mono, srcRate, outRate) : mono;
  return encodeWavPcm16(finalSamples, outRate);
}

function getDecoderContextConstructor() {
  if (typeof window === "undefined") return null;
  return (
    window.OfflineAudioContext ||
    window.webkitOfflineAudioContext ||
    window.AudioContext ||
    window.webkitAudioContext ||
    null
  );
}

export async function transcodeAudioBlobToWav(blob) {
  const DecoderCtx = getDecoderContextConstructor();
  if (!DecoderCtx) {
    throw new Error("AudioContext is unavailable for WAV conversion.");
  }

  const arrayBuffer = await blob.arrayBuffer();
  if (!arrayBuffer || arrayBuffer.byteLength === 0) {
    throw new Error("Stored audio clip is empty.");
  }

  const isOffline =
    typeof window !== "undefined" &&
    (DecoderCtx === window.OfflineAudioContext ||
      DecoderCtx === window.webkitOfflineAudioContext);
  const ctx = isOffline ? new DecoderCtx(1, TARGET_SAMPLE_RATE, TARGET_SAMPLE_RATE) : new DecoderCtx();

  try {
    const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
    const wavBytes = transcodeAudioBufferToWav(decoded, TARGET_SAMPLE_RATE);
    const wavBlob = new Blob([wavBytes], { type: "audio/wav" });
    return {
      wavBytes,
      wavBlob,
      durationMs: Math.round((decoded.duration || 0) * 1000),
    };
  } finally {
    if (typeof ctx.close === "function") {
      ctx.close().catch(() => {});
    }
  }
}

/**
 * Prepares any stored or fallback recorded Blob for Gemini API upload, preferring
 * clean RIFF PCM WAV (`audio/wav`) and validating container integrity locally.
 */
export async function prepareAudioBlobForApi(blob, hintMimeType = "") {
  if (!blob || blob.size === 0) {
    const err = new Error("Recorded audio clip is empty.");
    err.code = "INVALID_AUDIO";
    throw err;
  }

  const normMime = normalizeAudioMimeType(blob.type || hintMimeType || "audio/wav");
  const rawBuffer = await blob.arrayBuffer();
  const rawBytes = new Uint8Array(rawBuffer);

  if (normMime === "audio/wav") {
    const check = inspectAudioPayload(rawBytes, "audio/wav");
    if (check.valid) {
      if (rawBytes.length > MAX_INLINE_AUDIO_BYTES) {
        const err = new Error("Voice recording exceeds the inline audio size limit.");
        err.code = "TOO_LARGE";
        throw err;
      }
      return {
        blob,
        base64: encodeBytesToBase64(rawBytes),
        mimeType: "audio/wav",
        transcoded: false,
      };
    }
  }

  const hasBrowserDecoder = Boolean(getDecoderContextConstructor());
  let decodeError = null;

  try {
    const { wavBytes, wavBlob } = await transcodeAudioBlobToWav(blob);
    const check = inspectAudioPayload(wavBytes, "audio/wav");
    if (check.valid) {
      if (wavBytes.length > MAX_INLINE_AUDIO_BYTES) {
        const err = new Error("Voice recording exceeds the inline audio size limit.");
        err.code = "TOO_LARGE";
        throw err;
      }
      return {
        blob: wavBlob,
        base64: encodeBytesToBase64(wavBytes),
        mimeType: "audio/wav",
        transcoded: true,
      };
    }
  } catch (err) {
    decodeError = err;
  }

  // In a browser runtime where Web Audio is available, never forward undecodable
  // WebM/Ogg blobs that failed decodeAudioData — they are malformed or header-only.
  if (hasBrowserDecoder && (normMime === "audio/webm" || normMime === "audio/ogg")) {
    const err = new Error(
      "Recorded audio container is empty or malformed. Please record a new voice message."
    );
    err.code = "INVALID_AUDIO";
    err.cause = decodeError || undefined;
    throw err;
  }

  const fallbackCheck = inspectAudioPayload(rawBytes, normMime);
  if (!fallbackCheck.valid) {
    const err = new Error(
      fallbackCheck.reason || "Recorded audio is empty or corrupted. Please try recording again."
    );
    err.code = "INVALID_AUDIO";
    throw err;
  }

  if (rawBytes.length > MAX_INLINE_AUDIO_BYTES) {
    const err = new Error("Voice recording exceeds the inline audio size limit.");
    err.code = "TOO_LARGE";
    throw err;
  }

  return {
    blob,
    base64: encodeBytesToBase64(rawBytes),
    mimeType: normMime,
    transcoded: false,
  };
}

function pickRecorderFormat() {
  if (typeof MediaRecorder === "undefined") {
    return { recorder: "", api: "audio/webm" };
  }
  for (const candidate of MIME_CANDIDATES) {
    if (MediaRecorder.isTypeSupported(candidate.recorder)) {
      return candidate;
    }
  }
  return { recorder: "", api: "audio/webm" };
}

export class VoiceRecorder {
  constructor() {
    this.stream = null;
    this.recorder = null;
    this.audioContext = null;
    this.sourceNode = null;
    this.workletNode = null;
    this.scriptNode = null;
    this.silentGain = null;
    this.analyser = null;
    this.chunks = [];
    this.pcmChunks = [];
    this.inputSampleRate = TARGET_SAMPLE_RATE;
    this.startedAt = 0;
    this.rafId = null;
    this.tickInterval = null;
    this.format = pickRecorderFormat();
    this.isRecording = false;
    this._cancelPending = false;
  }

  async start({ onLevel, onTick } = {}) {
    if (this.isRecording) return;
    this._cancelPending = false;

    if (!navigator.mediaDevices?.getUserMedia) {
      const err = new Error("Microphone API is unavailable in this context.");
      err.code = "UNSUPPORTED";
      throw err;
    }

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
    } catch (rawErr) {
      const err = new Error(rawErr?.message || "Microphone access failed.");
      if (
        rawErr?.name === "NotAllowedError" ||
        rawErr?.name === "PermissionDeniedError" ||
        rawErr?.name === "SecurityError"
      ) {
        err.code = "PERMISSION_DENIED";
      } else if (
        rawErr?.name === "NotFoundError" ||
        rawErr?.name === "DevicesNotFoundError"
      ) {
        err.code = "NO_MICROPHONE";
      } else if (
        rawErr?.name === "NotReadableError" ||
        rawErr?.name === "TrackStartError"
      ) {
        err.code = "DEVICE_BUSY";
      } else {
        err.code = "MIC_ERROR";
      }
      throw err;
    }

    if (this._cancelPending) {
      for (const t of stream.getTracks()) t.stop();
      return;
    }

    const activeTracks = stream.getAudioTracks().filter((t) => t.readyState !== "ended");
    if (activeTracks.length === 0) {
      for (const t of stream.getTracks()) t.stop();
      const err = new Error("No active microphone audio track was found.");
      err.code = "NO_MICROPHONE";
      throw err;
    }

    this.stream = stream;
    this.chunks = [];
    this.pcmChunks = [];
    this.format = pickRecorderFormat();

    // Primary capture: clean PCM via Web Audio AudioWorklet (or ScriptProcessor fallback)
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        this.audioContext = new AudioCtx();
        if (this.audioContext.state === "suspended") {
          await this.audioContext.resume();
        }
        this.inputSampleRate = this.audioContext.sampleRate || 48000;
        this.sourceNode = this.audioContext.createMediaStreamSource(stream);

        // Live 60fps waveform meter
        this.analyser = this.audioContext.createAnalyser();
        this.analyser.fftSize = 64;
        this.analyser.smoothingTimeConstant = 0.72;
        this.sourceNode.connect(this.analyser);

        const bins = new Uint8Array(this.analyser.frequencyBinCount);
        const barCount = 24;
        const pumpLevels = () => {
          if (!this.isRecording || !this.analyser) return;
          this.analyser.getByteFrequencyData(bins);
          const levels = new Array(barCount);
          for (let i = 0; i < barCount; i++) {
            const binIndex = Math.min(
              bins.length - 1,
              Math.floor((i * bins.length) / barCount)
            );
            const norm = Math.min(1, (bins[binIndex] / 255) * 1.35);
            levels[i] = Math.max(0.08, norm);
          }
          if (onLevel) onLevel(levels);
          this.rafId = requestAnimationFrame(pumpLevels);
        };
        this.rafId = requestAnimationFrame(pumpLevels);

        // Zero-gain destination sink ensures Chromium keeps pumping audio quanta cleanly
        this.silentGain = this.audioContext.createGain();
        this.silentGain.gain.value = 0;
        this.silentGain.connect(this.audioContext.destination);

        let workletAttached = false;
        if (this.audioContext.audioWorklet && typeof AudioWorkletNode !== "undefined") {
          try {
            const workletUrl =
              typeof chrome !== "undefined" && chrome.runtime?.getURL
                ? chrome.runtime.getURL("pcm-worklet.js")
                : new URL("./pcm-worklet.js", import.meta.url).href;
            await this.audioContext.audioWorklet.addModule(workletUrl);
            if (this._cancelPending) {
              this._cleanup();
              return;
            }
            this.workletNode = new AudioWorkletNode(this.audioContext, "vox-pcm-processor", {
              numberOfInputs: 1,
              numberOfOutputs: 1,
              channelCount: 1,
            });
            this.workletNode.port.onmessage = (event) => {
              if (!this.isRecording) return;
              const samples = event.data;
              if (samples && samples.length > 0) {
                this.pcmChunks.push(
                  samples instanceof Float32Array ? samples : new Float32Array(samples)
                );
              }
            };
            this.sourceNode.connect(this.workletNode);
            this.workletNode.connect(this.silentGain);
            workletAttached = true;
          } catch (workletErr) {
            console.warn("[Vox] AudioWorklet fallback to ScriptProcessor:", workletErr);
          }
        }

        if (!workletAttached && typeof this.audioContext.createScriptProcessor === "function") {
          this.scriptNode = this.audioContext.createScriptProcessor(4096, 1, 1);
          this.scriptNode.onaudioprocess = (event) => {
            if (!this.isRecording) return;
            const channel = event.inputBuffer.getChannelData(0);
            if (channel && channel.length > 0) {
              this.pcmChunks.push(new Float32Array(channel));
            }
          };
          this.sourceNode.connect(this.scriptNode);
          this.scriptNode.connect(this.silentGain);
        }
      }
    } catch (ctxErr) {
      console.warn("[Vox] AudioContext init warning, falling back to MediaRecorder:", ctxErr);
    }

    // Secondary backup: whole-clip MediaRecorder (without timeslice) in case PCM nodes yield 0 frames
    if (typeof MediaRecorder !== "undefined") {
      try {
        const recorderOptions = this.format.recorder
          ? { mimeType: this.format.recorder }
          : undefined;
        this.recorder = new MediaRecorder(stream, recorderOptions);
        this.recorder.ondataavailable = (event) => {
          if (event.data && event.data.size > 0) {
            this.chunks.push(event.data);
          }
        };
        this.recorder.start();
      } catch (recErr) {
        this.recorder = null;
        if (!this.workletNode && !this.scriptNode) {
          this._cleanup();
          throw recErr;
        }
      }
    }

    this.startedAt = Date.now();
    this.isRecording = true;

    if (onTick) {
      onTick(0);
      this.tickInterval = setInterval(() => {
        if (this.isRecording) {
          onTick(Date.now() - this.startedAt);
        }
      }, 120);
    }
  }

  async stop() {
    if (!this.isRecording) {
      this._cleanup();
      return null;
    }

    const durationMs = Date.now() - this.startedAt;

    // Allow final ~75ms audio quantum to flush from AudioWorklet/ScriptProcessor
    await new Promise((resolve) => setTimeout(resolve, 75));

    if (this.workletNode) {
      try {
        this.workletNode.port.postMessage({ type: "stop" });
      } catch {
        // ignore
      }
    }

    const rawMime =
      this.recorder?.mimeType || this.format.recorder || "audio/webm";
    const fallbackMime = normalizeAudioMimeType(rawMime);

    const capturedPcm = mergeFloat32Chunks(this.pcmChunks);
    const capturedSampleRate = this.inputSampleRate || TARGET_SAMPLE_RATE;

    // If live PCM capture succeeded, encode deterministic RIFF WAV immediately without waiting on MediaRecorder
    if (
      durationMs >= MIN_RECORDING_DURATION_MS &&
      capturedPcm.length >= Math.floor(capturedSampleRate * 0.1)
    ) {
      const outRate =
        capturedSampleRate > TARGET_SAMPLE_RATE
          ? TARGET_SAMPLE_RATE
          : Math.max(8000, Math.round(capturedSampleRate));
      const finalSamples =
        capturedSampleRate > TARGET_SAMPLE_RATE
          ? downsampleFloat32(capturedPcm, capturedSampleRate, outRate)
          : capturedPcm;
      const wavBytes = encodeWavPcm16(finalSamples, outRate);
      const check = inspectAudioPayload(wavBytes, "audio/wav");

      if (check.valid) {
        if (this.recorder && this.recorder.state !== "inactive") {
          try {
            this.recorder.onstop = null;
            this.recorder.stop();
          } catch {
            // Ignore
          }
        }
        this._cleanup();

        if (wavBytes.length > MAX_INLINE_AUDIO_BYTES) {
          const err = new Error("Voice recording exceeds the inline audio size limit.");
          err.code = "TOO_LARGE";
          throw err;
        }
        return {
          blob: new Blob([wavBytes], { type: "audio/wav" }),
          base64: encodeBytesToBase64(wavBytes),
          mimeType: "audio/wav",
          durationMs,
        };
      }
    }

    // Backup: flush MediaRecorder and transcode to RIFF PCM WAV (or verified container)
    let recorderBlob = null;
    if (this.recorder && this.recorder.state !== "inactive") {
      try {
        recorderBlob = await new Promise((resolve, reject) => {
          const rec = this.recorder;
          rec.onstop = () => {
            try {
              resolve(new Blob(this.chunks, { type: rawMime || fallbackMime }));
            } catch (e) {
              reject(e);
            }
          };
          rec.onerror = (e) => reject(e.error || new Error("Recording error."));
          rec.stop();
        });
      } catch {
        recorderBlob = null;
      }
    }

    this._cleanup();

    if (durationMs < MIN_RECORDING_DURATION_MS) {
      const err = new Error("Recording was too short. Hold or speak a little longer.");
      err.code = "TOO_SHORT";
      throw err;
    }

    if (recorderBlob && recorderBlob.size > 0) {
      const prepared = await prepareAudioBlobForApi(recorderBlob, fallbackMime);
      return {
        ...prepared,
        durationMs,
      };
    }

    const err = new Error(
      "No audio data was captured from your microphone. Check your mic settings and try again."
    );
    err.code = "INVALID_AUDIO";
    throw err;
  }

  cancel() {
    this._cancelPending = true;
    if (this.recorder && this.recorder.state !== "inactive") {
      try {
        this.recorder.onstop = null;
        this.recorder.stop();
      } catch {
        // Ignore stop errors on cancel
      }
    }
    this._cleanup();
  }

  _cleanup() {
    this.isRecording = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.tickInterval !== null) {
      clearInterval(this.tickInterval);
      this.tickInterval = null;
    }
    if (this.workletNode) {
      try {
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      } catch {
        // ignore
      }
      this.workletNode = null;
    }
    if (this.scriptNode) {
      try {
        this.scriptNode.onaudioprocess = null;
        this.scriptNode.disconnect();
      } catch {
        // ignore
      }
      this.scriptNode = null;
    }
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // ignore
      }
      this.sourceNode = null;
    }
    if (this.silentGain) {
      try {
        this.silentGain.disconnect();
      } catch {
        // ignore
      }
      this.silentGain = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.audioContext) {
      this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
    this.analyser = null;
    this.recorder = null;
    this.chunks = [];
    this.pcmChunks = [];
  }
}
