import test from "node:test";
import assert from "node:assert/strict";
import {
  SpeechTranscriber,
  checkOnDeviceAvailability,
  isSpeechRecognitionSupported,
  mapSpeechError,
} from "../speech-transcriber.js";

function createMockRecognitionRegistry() {
  const instances = [];

  class MockSpeechRecognition {
    constructor() {
      this.continuous = false;
      this.interimResults = false;
      this.maxAlternatives = 1;
      this.lang = "";
      this.processLocally = false;
      this.started = false;
      this.stopped = false;
      this.aborted = false;
      this.onstart = null;
      this.onspeechstart = null;
      this.onresult = null;
      this.onerror = null;
      this.onend = null;
      instances.push(this);
    }

    start() {
      this.started = true;
      this.onstart?.();
    }

    stop() {
      this.stopped = true;
      queueMicrotask(() => this.onend?.());
    }

    abort() {
      this.aborted = true;
      this.onerror?.({ error: "aborted" });
      this.onend?.();
    }

    emitResult(results, resultIndex = 0) {
      this.onresult?.({ results, resultIndex });
    }
  }

  return { MockSpeechRecognition, instances };
}

function makeRes(transcript, isFinal) {
  return {
    isFinal,
    0: { transcript },
    length: 1,
  };
}

test("SpeechTranscriber accumulates interim/final results without duplicating indices", async () => {
  const { MockSpeechRecognition, instances } = createMockRecognitionRegistry();
  let elapsed = 0;
  const updates = [];

  const t = new SpeechTranscriber({
    RecognitionCtor: MockSpeechRecognition,
    win: { navigator: { language: "en-US" } },
  });

  t.start({
    language: "en-US",
    getElapsedMs: () => elapsed,
    onUpdate: (u) => updates.push(u),
  });

  assert.equal(instances.length, 1);
  const rec = instances[0];
  assert.equal(rec.continuous, true);
  assert.equal(rec.interimResults, true);
  assert.equal(rec.lang, "en-US");

  elapsed = 500;
  rec.emitResult([makeRes("hello", false)], 0);
  assert.equal(updates.at(-1).interimText, "hello");
  assert.equal(updates.at(-1).fullText, "Hello");

  elapsed = 1400;
  rec.emitResult([makeRes("hello world", true), makeRes("how", false)], 0);
  assert.equal(updates.at(-1).committedText, "Hello world");
  assert.equal(updates.at(-1).interimText, "how");

  // Re-emitting index 0 final + updating index 1 must NOT duplicate index 0
  elapsed = 2100;
  rec.emitResult([makeRes("hello world", true), makeRes("how are you", true)], 0);
  const finalResult = await t.stop();
  assert.equal(finalResult.text, "Hello world how are you");
  assert.equal(finalResult.segments.length, 2);
});

test("SpeechTranscriber auto-restarts across Chrome silence ends and flushes trailing interim on stop", async () => {
  const { MockSpeechRecognition, instances } = createMockRecognitionRegistry();
  let elapsed = 0;

  const t = new SpeechTranscriber({
    RecognitionCtor: MockSpeechRecognition,
    win: { navigator: { language: "en-US" } },
  });

  t.start({
    language: "ur-PK",
    autoRestart: true,
    getElapsedMs: () => elapsed,
  });

  const rec1 = instances[0];
  assert.equal(rec1.lang, "ur-PK");

  elapsed = 1000;
  rec1.emitResult([makeRes("السلام علیکم", true)], 0);

  // Simulate Chrome ending recognition automatically after silence
  rec1.onend?.();
  await new Promise((r) => setTimeout(r, 170));

  assert.equal(instances.length, 2);
  const rec2 = instances[1];
  elapsed = 3000;
  // Trailing interim word never marked final before stop()
  rec2.emitResult([makeRes("کیا حال ہے", false)], 0);

  const stopped = await t.stop();
  assert.equal(stopped.text, "السلام علیکم کیا حال ہے");
  assert.equal(stopped.segments.length, 2);
});

test("SpeechTranscriber supports pause and resume without losing committed text", async () => {
  const { MockSpeechRecognition, instances } = createMockRecognitionRegistry();
  const statuses = [];

  const t = new SpeechTranscriber({
    RecognitionCtor: MockSpeechRecognition,
    win: { navigator: { language: "en-US" } },
  });

  t.start({
    language: "en-US",
    onStatus: (s) => statuses.push(s),
  });

  instances[0].emitResult([makeRes("first part.", true)], 0);
  await t.pause();

  assert.equal(t.state, "paused");
  assert.ok(statuses.includes("paused"));

  t.resume();
  assert.equal(t.state, "listening");
  assert.equal(instances.length, 2);
  instances[1].emitResult([makeRes("second part.", true)], 0);

  const out = await t.stop();
  assert.equal(out.text, "First part. Second part.");
});

test("SpeechTranscriber ignores transient no-speech errors but surfaces not-allowed", () => {
  const { MockSpeechRecognition, instances } = createMockRecognitionRegistry();
  const errors = [];
  const statuses = [];

  const t = new SpeechTranscriber({
    RecognitionCtor: MockSpeechRecognition,
    win: { navigator: { language: "en-US" } },
  });

  t.start({
    language: "en-US",
    onStatus: (s) => statuses.push(s),
    onError: (e) => errors.push(e),
  });

  instances[0].onerror?.({ error: "no-speech" });
  assert.equal(errors.length, 0);
  assert.ok(statuses.includes("silence"));
  assert.equal(t.state, "listening");

  instances[0].onerror?.({ error: "not-allowed" });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, "PERMISSION_DENIED");
  assert.equal(t.state, "idle");
});

test("on-device availability and error helpers handle browser capabilities cleanly", async () => {
  assert.equal(isSpeechRecognitionSupported({}), false);
  assert.equal(
    isSpeechRecognitionSupported({ webkitSpeechRecognition: class {} }),
    true
  );

  const unsupportedStatus = await checkOnDeviceAvailability("en-US", {
    webkitSpeechRecognition: class {},
  });
  assert.equal(unsupportedStatus, "unsupported");

  const availableStatus = await checkOnDeviceAvailability("en-US", {
    SpeechRecognition: {
      available: async ({ langs, processLocally }) =>
        langs[0] === "en-US" && processLocally ? "available" : "unavailable",
    },
  });
  assert.equal(availableStatus, "available");

  assert.equal(
    mapSpeechError("language-not-supported", { onDevice: true, language: "ur-PK" }).code,
    "ON_DEVICE_UNAVAILABLE"
  );
  assert.equal(mapSpeechError("network").code, "NETWORK_ERROR");
});
