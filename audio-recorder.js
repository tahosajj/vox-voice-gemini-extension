/**
 * Microphone capture, live Web Audio waveform analyser, and encoding helpers
 * for Chrome Side Panel voice input.
 */

const MIME_CANDIDATES = [
  { recorder: "audio/webm;codecs=opus", api: "audio/webm" },
  { recorder: "audio/webm", api: "audio/webm" },
  { recorder: "audio/ogg;codecs=opus", api: "audio/ogg" },
  { recorder: "audio/ogg", api: "audio/ogg" },
];

export const MAX_INLINE_AUDIO_BYTES = 18 * 1024 * 1024; // Safety margin below 20MB API cap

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
  const base = String(rawMime || "audio/webm")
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
  if (base === "audio/x-wav") return "audio/wav";
  if (base === "audio/mp4") return "audio/m4a";
  return "audio/webm";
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
    this.analyser = null;
    this.chunks = [];
    this.startedAt = 0;
    this.rafId = null;
    this.tickInterval = null;
    this.format = pickRecorderFormat();
    this.isRecording = false;
  }

  async start({ onLevel, onTick } = {}) {
    if (this.isRecording) return;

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

    this.stream = stream;
    this.chunks = [];
    this.format = pickRecorderFormat();

    const recorderOptions = this.format.recorder
      ? { mimeType: this.format.recorder }
      : undefined;

    this.recorder = new MediaRecorder(stream, recorderOptions);
    this.recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        this.chunks.push(event.data);
      }
    };

    // Set up Web Audio analyser for real-time 60fps waveform meter
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.audioContext = new AudioCtx();
      const source = this.audioContext.createMediaStreamSource(stream);
      this.analyser = this.audioContext.createAnalyser();
      this.analyser.fftSize = 64;
      this.analyser.smoothingTimeConstant = 0.72;
      source.connect(this.analyser);

      const bins = new Uint8Array(this.analyser.frequencyBinCount);
      const barCount = 24;

      const pumpLevels = () => {
        if (!this.isRecording || !this.analyser) return;
        this.analyser.getByteFrequencyData(bins);
        const levels = new Array(barCount);
        for (let i = 0; i < barCount; i++) {
          const binIndex = Math.min(bins.length - 1, Math.floor((i * bins.length) / barCount));
          // Slightly boost speech frequencies
          const norm = Math.min(1, (bins[binIndex] / 255) * 1.35);
          levels[i] = Math.max(0.08, norm);
        }
        if (onLevel) onLevel(levels);
        this.rafId = requestAnimationFrame(pumpLevels);
      };
      this.rafId = requestAnimationFrame(pumpLevels);
    } catch {
      // Visualizer is optional enhancement; recording continues smoothly without it
    }

    this.startedAt = Date.now();
    this.isRecording = true;
    this.recorder.start(150);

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
    if (!this.isRecording || !this.recorder) {
      this._cleanup();
      return null;
    }

    const durationMs = Date.now() - this.startedAt;
    const rawMime = this.recorder.mimeType || this.format.recorder || "audio/webm";
    const apiMime = normalizeAudioMimeType(rawMime);

    const blob = await new Promise((resolve, reject) => {
      const rec = this.recorder;
      rec.onstop = () => {
        try {
          const finalBlob = new Blob(this.chunks, { type: rawMime || apiMime });
          resolve(finalBlob);
        } catch (e) {
          reject(e);
        }
      };
      rec.onerror = (e) => reject(e.error || new Error("Recording error."));
      try {
        rec.stop();
      } catch (e) {
        reject(e);
      }
    });

    this._cleanup();

    if (!blob || blob.size === 0 || durationMs < 250) {
      const err = new Error("Recording was too short. Hold or speak a little longer.");
      err.code = "TOO_SHORT";
      throw err;
    }

    if (blob.size > MAX_INLINE_AUDIO_BYTES) {
      const err = new Error("Voice recording exceeds the 18 MB inline limit.");
      err.code = "TOO_LARGE";
      throw err;
    }

    const base64 = await blobToBase64(blob);
    return {
      blob,
      base64,
      mimeType: apiMime,
      durationMs,
    };
  }

  cancel() {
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
  }
}
