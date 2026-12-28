import test from "node:test";
import assert from "node:assert/strict";
import {
  TARGET_SAMPLE_RATE,
  decodeBase64ToBytes,
  downsampleFloat32,
  encodeBytesToBase64,
  encodeWavPcm16,
  inspectAudioPayload,
  mergeFloat32Chunks,
  normalizeAudioMimeType,
  prepareAudioBlobForApi,
  sanitizeBase64Audio,
  transcodeAudioBufferToWav,
} from "../audio-recorder.js";
import { transcribeAudio } from "../gemini-client.js";

function makeSineWave(durationSec = 0.5, sampleRate = 48000, freq = 440) {
  const len = Math.floor(durationSec * sampleRate);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = 0.35 * Math.sin((2 * Math.PI * freq * i) / sampleRate);
  }
  return out;
}

test("encodeWavPcm16 produces a spec-compliant RIFF/WAVE PCM16 header and payload", () => {
  const samples = downsampleFloat32(makeSineWave(0.25, 48000), 48000, TARGET_SAMPLE_RATE);
  const wav = encodeWavPcm16(samples, TARGET_SAMPLE_RATE);
  const check = inspectAudioPayload(wav, "audio/wav");

  assert.equal(check.valid, true);
  assert.equal(wav.length, 44 + samples.length * 2);

  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  assert.equal(String.fromCharCode(...wav.slice(0, 4)), "RIFF");
  assert.equal(String.fromCharCode(...wav.slice(8, 12)), "WAVE");
  assert.equal(String.fromCharCode(...wav.slice(12, 16)), "fmt ");
  assert.equal(view.getUint16(20, true), 1); // PCM format
  assert.equal(view.getUint16(22, true), 1); // mono
  assert.equal(view.getUint32(24, true), 16000); // 16 kHz
  assert.equal(view.getUint16(34, true), 16); // 16-bit
  assert.equal(String.fromCharCode(...wav.slice(36, 40)), "data");
  assert.equal(view.getUint32(40, true), samples.length * 2);
});

test("mergeFloat32Chunks and downsampleFloat32 preserve signal length accurately", () => {
  const a = new Float32Array(2400).fill(0.25);
  const b = new Float32Array(2400).fill(-0.25);
  const merged = mergeFloat32Chunks([a, b]);
  assert.equal(merged.length, 4800);

  const down = downsampleFloat32(merged, 48000, 16000);
  assert.equal(down.length, 1600);
  assert.ok(Math.abs(down[100] - 0.25) < 1e-5);
  assert.ok(Math.abs(down[1200] + 0.25) < 1e-5);
});

test("inspectAudioPayload catches empty, truncated WAV, and header-only WebM containers", () => {
  assert.equal(inspectAudioPayload(new Uint8Array(0), "audio/wav").valid, false);

  // Header-only 44-byte WAV (0 data bytes) must fail local validation
  const emptyWav = encodeWavPcm16(new Float32Array(0), 16000);
  assert.equal(inspectAudioPayload(emptyWav, "audio/wav").valid, false);

  // Header-only Chromium WebM (~350 bytes with EBML magic but no real Opus frames)
  const stubWebm = new Uint8Array(350);
  stubWebm.set([0x1a, 0x45, 0xdf, 0xa3], 0);
  assert.equal(inspectAudioPayload(stubWebm, "audio/webm").valid, false);

  // Valid non-trivial WebM payload passes
  const validWebm = new Uint8Array(2400);
  validWebm.set([0x1a, 0x45, 0xdf, 0xa3], 0);
  assert.equal(inspectAudioPayload(validWebm, "audio/webm").valid, true);
});

test("sanitizeBase64Audio strips data URI prefixes and whitespace accurately", () => {
  const samples = makeSineWave(0.1, 16000);
  const wav = encodeWavPcm16(samples, 16000);
  const b64 = encodeBytesToBase64(wav);
  const dirty = `data:audio/wav;base64,${b64.slice(0, 20)}\n  ${b64.slice(20)} `;
  assert.equal(sanitizeBase64Audio(dirty), b64);

  const decoded = decodeBase64ToBytes(dirty);
  assert.deepEqual(decoded, wav);
});

test("transcodeAudioBufferToWav downmixes stereo 48kHz buffers into 16kHz mono WAV", () => {
  const len = 48000 * 0.2; // 0.2s @ 48kHz -> 3200 samples @ 16kHz
  const left = new Float32Array(len).fill(0.4);
  const right = new Float32Array(len).fill(0.0);
  const fakeBuffer = {
    length: len,
    numberOfChannels: 2,
    sampleRate: 48000,
    getChannelData: (c) => (c === 0 ? left : right),
  };

  const wav = transcodeAudioBufferToWav(fakeBuffer, 16000);
  const check = inspectAudioPayload(wav, "audio/wav");
  assert.equal(check.valid, true);
  assert.equal(check.dataBytes, 3200 * 2);

  // Stereo mixdown (0.4 + 0.0)/2 = 0.2 => ~6553 int16
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const firstSample = view.getInt16(44, true);
  assert.ok(firstSample > 6000 && firstSample < 7000);
});

test("prepareAudioBlobForApi rejects empty or broken blobs locally without API calls", async () => {
  await assert.rejects(
    () => prepareAudioBlobForApi(new Blob([], { type: "audio/webm" }), "audio/webm"),
    /empty/i
  );

  // Corrupted tiny WebM (just EBML header, no AudioContext in Node -> fails local validation)
  const badWebm = new Uint8Array(220);
  badWebm.set([0x1a, 0x45, 0xdf, 0xa3], 0);
  await assert.rejects(
    () => prepareAudioBlobForApi(new Blob([badWebm], { type: "audio/webm" }), "audio/webm"),
    /too small|corrupted|malformed/i
  );

  // Valid WAV blob passes directly with no transcode
  const wav = encodeWavPcm16(makeSineWave(0.2, 16000), 16000);
  const prepared = await prepareAudioBlobForApi(new Blob([wav], { type: "audio/wav" }));
  assert.equal(prepared.mimeType, "audio/wav");
  assert.equal(prepared.transcoded, false);
  assert.ok(prepared.base64.length > 100);
});

test("normalizeAudioMimeType maps codec parameters and aliases consistently", () => {
  assert.equal(normalizeAudioMimeType("audio/webm;codecs=opus"), "audio/webm");
  assert.equal(normalizeAudioMimeType("audio/x-wav"), "audio/wav");
  assert.equal(normalizeAudioMimeType("audio/mp4"), "audio/m4a");
  assert.equal(normalizeAudioMimeType(""), "audio/wav");
});

test("transcribeAudio rejects malformed/empty base64 before calling network and sends valid WAV to v1beta", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalled = 0;
  let capturedBody = null;
  let capturedUrl = null;

  globalThis.fetch = async (url, init) => {
    fetchCalled++;
    capturedUrl = url;
    capturedBody = JSON.parse(init.body);
    return new Response(
      JSON.stringify({
        steps: [
          {
            type: "model_output",
            content: [{ type: "text", text: "Hello Gemini" }],
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    // 1. Empty / header-only audio is blocked before fetch
    await assert.rejects(
      () =>
        transcribeAudio({
          apiKey: "test-key",
          base64Audio: encodeBytesToBase64(encodeWavPcm16(new Float32Array(0), 16000)),
          mimeType: "audio/wav",
        }),
      /no speech frames/i
    );
    assert.equal(fetchCalled, 0);

    // 2. Valid 16 kHz PCM WAV sends expected v1beta payload and returns transcript
    const wav = encodeWavPcm16(makeSineWave(0.2, 16000), 16000);
    const text = await transcribeAudio({
      apiKey: "test-key",
      base64Audio: `data:audio/wav;base64,${encodeBytesToBase64(wav)}`,
      mimeType: "audio/x-wav",
    });

    assert.equal(text, "Hello Gemini");
    assert.equal(fetchCalled, 1);
    assert.equal(capturedUrl, "https://generativelanguage.googleapis.com/v1beta/interactions");
    assert.equal(capturedBody.model, "gemini-transcribe-1");
    assert.equal(capturedBody.input[0].type, "audio");
    assert.equal(capturedBody.input[0].mime_type, "audio/wav");
    assert.equal(capturedBody.generation_config.transcription_config.mode, "smart");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("transcribeAudio falls back to gemini-3.5-flash-lite when gemini-transcribe-1 rejects valid audio, but rethrows auth errors", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const wav = encodeWavPcm16(makeSineWave(0.2, 16000), 16000);
  const b64 = encodeBytesToBase64(wav);

  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, model: body.model, body });

    if (body.model === "gemini-transcribe-1") {
      return new Response(
        JSON.stringify({
          error: {
            code: 400,
            message: "Unable to process input: the file or media data is empty, corrupted, or malformed.",
          },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }

    return new Response(
      JSON.stringify({
        steps: [
          {
            type: "model_output",
            content: [{ type: "text", text: "Fallback transcript text." }],
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    const transcript = await transcribeAudio({
      apiKey: "test-key",
      base64Audio: b64,
      mimeType: "audio/wav",
    });

    assert.equal(transcript, "Fallback transcript text.");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].model, "gemini-transcribe-1");
    assert.equal(calls[1].model, "gemini-3.5-flash-lite");
    assert.equal(calls[1].url, "https://generativelanguage.googleapis.com/v1/interactions");
    assert.equal(calls[1].body.input[1].mime_type, "audio/wav");

    // Auth errors (401) must NOT fall back
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: { message: "API key invalid" } }), { status: 401 });
    await assert.rejects(
      () => transcribeAudio({ apiKey: "bad-key", base64Audio: b64, mimeType: "audio/wav" }),
      /API key invalid/i
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("prepareAudioBlobForApi rejects undecodable WebM in browser runtime instead of sending corrupt bytes", async () => {
  const originalWindow = globalThis.window;
  globalThis.window = {
    OfflineAudioContext: class FakeOfflineAudioContext {
      async decodeAudioData() {
        throw new Error("EncodingError: Unable to decode audio data");
      }
    },
  };

  try {
    const badWebm = new Uint8Array(1500);
    badWebm.set([0x1a, 0x45, 0xdf, 0xa3], 0);
    await assert.rejects(
      () => prepareAudioBlobForApi(new Blob([badWebm], { type: "audio/webm" }), "audio/webm"),
      /empty or malformed/i
    );
  } finally {
    if (originalWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = originalWindow;
    }
  }
});

