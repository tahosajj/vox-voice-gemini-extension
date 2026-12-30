/**
 * Zero-API browser speech transcription engine built on Chrome's Web Speech API
 * (SpeechRecognition / webkitSpeechRecognition) with optional Chrome 139+
 * on-device recognition, silence auto-restart, pause/resume, and timed segments.
 */

import {
  cleanTranscriptText,
  isRtlLanguage,
  joinTranscriptParts,
} from "./transcript-utils.js";

export function getSpeechRecognitionConstructor(win = globalThis) {
  if (!win) return null;
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

export function isSpeechRecognitionSupported(win = globalThis) {
  return Boolean(getSpeechRecognitionConstructor(win));
}

export function isOnDeviceApiSupported(win = globalThis) {
  const Ctor = getSpeechRecognitionConstructor(win);
  if (!Ctor) return false;
  try {
    return typeof Ctor.available === "function";
  } catch {
    return false;
  }
}

export function resolveRecognitionLang(language, win = globalThis) {
  if (language && language !== "auto") {
    return language;
  }
  const navLang = win?.navigator?.language;
  return navLang || "en-US";
}

/**
 * Checks Chrome 139+ on-device speech pack availability for the requested language.
 * Returns "available" | "downloadable" | "downloading" | "unavailable" | "unsupported".
 */
export async function checkOnDeviceAvailability(language, win = globalThis) {
  const Ctor = getSpeechRecognitionConstructor(win);
  if (!Ctor || typeof Ctor.available !== "function") {
    return "unsupported";
  }
  const targetLang = resolveRecognitionLang(language, win);
  try {
    const status = await Ctor.available({
      langs: [targetLang],
      processLocally: true,
    });
    return status || "unavailable";
  } catch {
    return "unavailable";
  }
}

/**
 * Triggers Chrome 139+ on-device language pack installation when downloadable.
 */
export async function installOnDeviceLanguagePack(language, win = globalThis) {
  const Ctor = getSpeechRecognitionConstructor(win);
  if (!Ctor || typeof Ctor.install !== "function") {
    throw new Error("On-device language pack installation is not supported in this Chrome version.");
  }
  const targetLang = resolveRecognitionLang(language, win);
  const ok = await Ctor.install({
    langs: [targetLang],
    processLocally: true,
  });
  return Boolean(ok);
}

export function mapSpeechError(errorCode, { onDevice = false, language = "" } = {}) {
  switch (errorCode) {
    case "not-allowed":
    case "service-not-allowed": {
      const err = new Error("Microphone permission is needed to transcribe speech.");
      err.code = "PERMISSION_DENIED";
      return err;
    }
    case "audio-capture": {
      const err = new Error("No microphone was detected or the audio device is busy.");
      err.code = "NO_MICROPHONE";
      return err;
    }
    case "network": {
      const err = new Error(
        onDevice
          ? "Speech recognition failed on this network/device configuration."
          : "Chrome speech recognition requires an active internet connection (or switch to On-Device mode in Settings if supported by your Chrome version)."
      );
      err.code = "NETWORK_ERROR";
      return err;
    }
    case "language-not-supported": {
      const err = new Error(
        onDevice
          ? `On-device recognition is not available for ${language || "this language"}. Try Standard mode in Settings.`
          : `Selected language (${language || "default"}) is not supported by Chrome speech recognition.`
      );
      err.code = onDevice ? "ON_DEVICE_UNAVAILABLE" : "LANGUAGE_UNSUPPORTED";
      return err;
    }
    default: {
      const err = new Error(`Speech recognition error (${errorCode || "unknown"}).`);
      err.code = "SPEECH_ERROR";
      return err;
    }
  }
}

export class SpeechTranscriber {
  constructor({ RecognitionCtor = null, win = globalThis } = {}) {
    this._win = win;
    this._RecognitionCtor = RecognitionCtor || getSpeechRecognitionConstructor(win);

    this.state = "idle"; // "idle" | "listening" | "paused" | "stopping"
    this.recognition = null;
    this.language = "en-US";
    this.recognitionMode = "auto"; // "auto" | "on-device"
    this.autoRestart = true;
    this.autoCapitalize = true;

    this.committedSegments = [];
    this.committedText = "";
    this.interimText = "";
    this._sessionFinalIndices = new Set();
    this._currentSegmentStartMs = 0;
    this._restartTimer = null;
    this._consecutiveErrors = 0;
    this._lastErrorAt = 0;
    this._startedClockAt = 0;
    this._getElapsedMs = null;
    this._endResolvers = [];

    this._callbacks = {};
  }

  _elapsedMs() {
    if (typeof this._getElapsedMs === "function") {
      return Math.max(0, Math.round(this._getElapsedMs()));
    }
    if (!this._startedClockAt) return 0;
    return Math.max(0, Date.now() - this._startedClockAt);
  }

  _isRtl() {
    return isRtlLanguage(resolveRecognitionLang(this.language, this._win));
  }

  _buildCombinedText() {
    const base = this.committedText;
    const live = this.interimText.trim();
    if (!live) return base;
    return joinTranscriptParts(base, live, {
      autoCapitalize: this.autoCapitalize,
      isRtl: this._isRtl(),
    });
  }

  _emitUpdate() {
    this._callbacks.onUpdate?.({
      committedText: this.committedText,
      interimText: this.interimText,
      fullText: this._buildCombinedText(),
      segments: [...this.committedSegments],
      state: this.state,
    });
  }

  _commitChunk(rawChunk, startMs, endMs) {
    const trimmed = String(rawChunk || "").trim();
    if (!trimmed) return;

    const isRtl = this._isRtl();
    const startsNewSentence =
      !this.committedText || /[.!?]\s*$/.test(this.committedText);
    const cleanedSegment = cleanTranscriptText(trimmed, {
      autoCapitalize: this.autoCapitalize && startsNewSentence,
      isRtl,
    });
    if (!cleanedSegment) return;

    const safeStart = Math.max(0, Math.round(startMs));
    const safeEnd = Math.max(safeStart + 250, Math.round(endMs));

    this.committedSegments.push({
      text: cleanedSegment,
      startMs: safeStart,
      endMs: safeEnd,
    });
    this.committedText = joinTranscriptParts(this.committedText, cleanedSegment, {
      autoCapitalize: this.autoCapitalize,
      isRtl,
    });
  }

  _flushInterimIfAny() {
    const leftover = this.interimText.trim();
    if (!leftover) return;
    this.interimText = "";
    this._commitChunk(leftover, this._currentSegmentStartMs, this._elapsedMs());
  }

  _resolveEndWaiters() {
    if (this._endResolvers.length === 0) return;
    const waiters = this._endResolvers.splice(0);
    for (const resolve of waiters) {
      resolve();
    }
  }

  _waitForRecognitionEnd(timeoutMs = 450) {
    if (!this.recognition) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this._endResolvers.push(done);
    });
  }

  _clearRestartTimer() {
    if (this._restartTimer !== null) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
  }

  _spawnRecognitionSession() {
    if (!this._RecognitionCtor) {
      const err = new Error(
        "Built-in Speech Recognition is unavailable in this browser. Please use Google Chrome or Microsoft Edge."
      );
      err.code = "UNSUPPORTED";
      throw err;
    }

    const rec = new this._RecognitionCtor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    if (this.language && this.language !== "auto") {
      rec.lang = this.language;
    } else if (this._win?.navigator?.language) {
      rec.lang = this._win.navigator.language;
    }

    const useOnDevice = this.recognitionMode === "on-device";
    if (useOnDevice && "processLocally" in rec) {
      rec.processLocally = true;
    }

    this._sessionFinalIndices = new Set();
    this._currentSegmentStartMs = this._elapsedMs();
    let hadFatalError = false;

    rec.onstart = () => {
      this._consecutiveErrors = 0;
      if (this.state === "listening") {
        this._callbacks.onStatus?.("listening");
      }
    };

    rec.onspeechstart = () => {
      this._currentSegmentStartMs = this._elapsedMs();
    };

    rec.onresult = (event) => {
      if (this.state !== "listening" && this.state !== "stopping") return;
      this._consecutiveErrors = 0;

      const results = event?.results;
      if (!results) return;

      const interimParts = [];

      for (let i = 0; i < results.length; i++) {
        const res = results[i];
        const alt = res?.[0];
        const transcript = String(alt?.transcript || "");
        if (!transcript) continue;

        if (res.isFinal) {
          if (!this._sessionFinalIndices.has(i)) {
            this._sessionFinalIndices.add(i);
            const nowMs = this._elapsedMs();
            const segStart = Math.min(this._currentSegmentStartMs, nowMs);
            this._commitChunk(transcript, segStart, nowMs);
            this._currentSegmentStartMs = nowMs;
          }
        } else {
          interimParts.push(transcript.trim());
        }
      }

      // Also scan earlier non-final entries only if browser shifted interim indices
      this.interimText = interimParts.filter(Boolean).join(" ").trim();
      this._emitUpdate();
    };

    rec.onerror = (event) => {
      const code = event?.error || "unknown";

      // Normal silence pause during continuous listening — let onend restart smoothly
      if (code === "no-speech") {
        if (this.state === "listening") {
          this._callbacks.onStatus?.("silence");
        }
        return;
      }

      // Intentional stop/pause/cancel triggers "aborted" in Chrome
      if (code === "aborted" && this.state !== "listening") {
        return;
      }

      const mapped = mapSpeechError(code, {
        onDevice: useOnDevice,
        language: rec.lang,
      });

      const fatalCodes = new Set([
        "PERMISSION_DENIED",
        "NO_MICROPHONE",
        "LANGUAGE_UNSUPPORTED",
        "ON_DEVICE_UNAVAILABLE",
      ]);

      const now = Date.now();
      if (now - this._lastErrorAt < 2500) {
        this._consecutiveErrors += 1;
      } else {
        this._consecutiveErrors = 1;
      }
      this._lastErrorAt = now;

      if (fatalCodes.has(mapped.code) || this._consecutiveErrors >= 3) {
        hadFatalError = true;
        this.state = "idle";
        this._clearRestartTimer();
        this.recognition = null;
        this._resolveEndWaiters();
        this._callbacks.onError?.(mapped);
      }
    };

    rec.onend = () => {
      if (this.recognition === rec) {
        this.recognition = null;
      }
      this._resolveEndWaiters();

      if (hadFatalError) return;

      if (this.state === "listening") {
        // Flush any dangling interim text before Chrome starts a new continuous window
        this._flushInterimIfAny();
        this._emitUpdate();

        if (this.autoRestart) {
          this._clearRestartTimer();
          this._restartTimer = setTimeout(() => {
            if (this.state !== "listening") return;
            try {
              this._spawnRecognitionSession();
            } catch (err) {
              this.state = "idle";
              this._callbacks.onError?.(err);
            }
          }, 120);
        } else {
          this.state = "idle";
          this._callbacks.onEnded?.({
            text: this.committedText,
            segments: [...this.committedSegments],
          });
        }
      } else if (this.state === "paused" || this.state === "stopping") {
        this._flushInterimIfAny();
        this._emitUpdate();
      }
    };

    this.recognition = rec;
    rec.start();
  }

  start({
    language = "en-US",
    recognitionMode = "auto",
    autoRestart = true,
    autoCapitalize = true,
    getElapsedMs = null,
    onUpdate,
    onStatus,
    onError,
    onEnded,
  } = {}) {
    if (this.state === "listening" || this.state === "paused") {
      this.cancel();
    }

    if (!this._RecognitionCtor) {
      const err = new Error(
        "Built-in Speech Recognition is unavailable in this browser. Please use Google Chrome or Microsoft Edge."
      );
      err.code = "UNSUPPORTED";
      throw err;
    }

    this.language = language;
    this.recognitionMode = recognitionMode;
    this.autoRestart = Boolean(autoRestart);
    this.autoCapitalize = Boolean(autoCapitalize);
    this._getElapsedMs = getElapsedMs;
    this._callbacks = { onUpdate, onStatus, onError, onEnded };

    this.committedSegments = [];
    this.committedText = "";
    this.interimText = "";
    this._consecutiveErrors = 0;
    this._startedClockAt = Date.now();
    this.state = "listening";

    try {
      this._spawnRecognitionSession();
    } catch (err) {
      this.state = "idle";
      this.recognition = null;
      throw err;
    }
  }

  async pause() {
    if (this.state !== "listening") return;
    this.state = "paused";
    this._clearRestartTimer();

    const rec = this.recognition;
    if (rec) {
      const waitEnd = this._waitForRecognitionEnd(350);
      try {
        rec.stop();
      } catch {
        // ignore
      }
      await waitEnd;
    }
    this._flushInterimIfAny();
    this._emitUpdate();
    this._callbacks.onStatus?.("paused");
  }

  resume() {
    if (this.state !== "paused") return;
    this.state = "listening";
    this._consecutiveErrors = 0;
    this._spawnRecognitionSession();
    this._emitUpdate();
  }

  async stop() {
    if (this.state === "idle") {
      return {
        text: this.committedText,
        segments: [...this.committedSegments],
      };
    }

    this.state = "stopping";
    this._clearRestartTimer();

    const rec = this.recognition;
    if (rec) {
      const waitEnd = this._waitForRecognitionEnd(450);
      try {
        rec.stop();
      } catch {
        // ignore
      }
      await waitEnd;
    }

    this._flushInterimIfAny();
    this.state = "idle";
    this.recognition = null;
    this._emitUpdate();

    return {
      text: this.committedText,
      segments: [...this.committedSegments],
    };
  }

  cancel() {
    this.state = "idle";
    this._clearRestartTimer();
    const rec = this.recognition;
    this.recognition = null;
    this.interimText = "";
    this.committedText = "";
    this.committedSegments = [];
    this._resolveEndWaiters();
    if (rec) {
      try {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        rec.abort();
      } catch {
        // ignore
      }
    }
  }
}
