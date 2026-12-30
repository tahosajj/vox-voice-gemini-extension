import test from "node:test";
import assert from "node:assert/strict";
import {
  TARGET_SAMPLE_RATE,
  downsampleFloat32,
  encodeWavPcm16,
  finalizeLocalAudioBlob,
  formatDuration,
  inspectAudioPayload,
  mergeFloat32Chunks,
  normalizeAudioMimeType,
  transcodeAudioBufferToWav,
} from "../audio-recorder.js";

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
  assert.equal(view.getUint16(20, true), 1);
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint16(34, true), 16);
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

  const emptyWav = encodeWavPcm16(new Float32Array(0), 16000);
  assert.equal(inspectAudioPayload(emptyWav, "audio/wav").valid, false);

  const stubWebm = new Uint8Array(350);
  stubWebm.set([0x1a, 0x45, 0xdf, 0xa3], 0);
  assert.equal(inspectAudioPayload(stubWebm, "audio/webm").valid, false);

  const validWebm = new Uint8Array(2400);
  validWebm.set([0x1a, 0x45, 0xdf, 0xa3], 0);
  assert.equal(inspectAudioPayload(validWebm, "audio/webm").valid, true);
});

test("transcodeAudioBufferToWav downmixes stereo 48kHz buffers into 16kHz mono WAV", () => {
  const len = 48000 * 0.2;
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

  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const firstSample = view.getInt16(44, true);
  assert.ok(firstSample > 6000 && firstSample < 7000);
});

test("finalizeLocalAudioBlob returns valid blobs and rejects empty/corrupt ones", async () => {
  assert.equal(await finalizeLocalAudioBlob(new Blob([], { type: "audio/wav" })), null);

  const wav = encodeWavPcm16(makeSineWave(0.2, 16000), 16000);
  const res = await finalizeLocalAudioBlob(new Blob([wav], { type: "audio/wav" }));
  assert.equal(res.mimeType, "audio/wav");
  assert.ok(res.blob.size > 44);
});

test("normalizeAudioMimeType and formatDuration behave consistently", () => {
  assert.equal(normalizeAudioMimeType("audio/webm;codecs=opus"), "audio/webm");
  assert.equal(normalizeAudioMimeType("audio/x-wav"), "audio/wav");
  assert.equal(normalizeAudioMimeType("audio/mp4"), "audio/m4a");
  assert.equal(normalizeAudioMimeType(""), "audio/wav");
  assert.equal(formatDuration(0), "0:00");
  assert.equal(formatDuration(65000), "1:05");
});
