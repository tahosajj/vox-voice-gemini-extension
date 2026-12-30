import test from "node:test";
import assert from "node:assert/strict";
import {
  SUPPORTED_LANGUAGES,
  buildSessionMarkdownExport,
  buildSessionSrtExport,
  buildSessionTextExport,
  buildSrtFromEntry,
  buildSrtFromSegments,
  cleanTranscriptText,
  countWords,
  formatClockTimestamp,
  formatSrtTimestamp,
  getLanguageMeta,
  isRtlLanguage,
  joinTranscriptParts,
} from "../transcript-utils.js";

test("SUPPORTED_LANGUAGES includes English, Urdu, Arabic, Hindi, and Browser Default", () => {
  const codes = new Set(SUPPORTED_LANGUAGES.map((l) => l.code));
  assert.ok(codes.has("en-US"));
  assert.ok(codes.has("ur-PK"));
  assert.ok(codes.has("ar-SA"));
  assert.ok(codes.has("hi-IN"));
  assert.ok(codes.has("auto"));

  assert.equal(getLanguageMeta("ur-PK").dir, "rtl");
  assert.equal(getLanguageMeta("en-US").dir, "ltr");
  assert.equal(isRtlLanguage("ur-PK"), true);
  assert.equal(isRtlLanguage("ar-SA"), true);
  assert.equal(isRtlLanguage("en-US"), false);
});

test("countWords handles English, Urdu, and whitespace cleanly", () => {
  assert.equal(countWords(""), 0);
  assert.equal(countWords("   \n\t "), 0);
  assert.equal(countWords("hello world from vox"), 4);
  assert.equal(countWords("آج موسم بہت اچھا ہے"), 5);
});

test("cleanTranscriptText and joinTranscriptParts format LTR and preserve RTL", () => {
  assert.equal(
    cleanTranscriptText("  hello   world .  this is great ! ", {
      autoCapitalize: true,
      isRtl: false,
    }),
    "Hello world. This is great!"
  );

  assert.equal(
    joinTranscriptParts("hello world.", "how are you", {
      autoCapitalize: true,
      isRtl: false,
    }),
    "Hello world. How are you"
  );

  // RTL Urdu text should remain untouched aside from whitespace normalization
  assert.equal(
    joinTranscriptParts("السلام علیکم", "آپ کیسے ہیں", {
      autoCapitalize: true,
      isRtl: true,
    }),
    "السلام علیکم آپ کیسے ہیں"
  );
});

test("formatSrtTimestamp and formatClockTimestamp format milliseconds accurately", () => {
  assert.equal(formatClockTimestamp(0), "00:00");
  assert.equal(formatClockTimestamp(65000), "01:05");
  assert.equal(formatClockTimestamp(3661000), "1:01:01");

  assert.equal(formatSrtTimestamp(0), "00:00:00,000");
  assert.equal(formatSrtTimestamp(1234), "00:00:01,234");
  assert.equal(formatSrtTimestamp(3723456), "01:02:03,456");
});

test("buildSrtFromSegments and buildSessionSrtExport create valid non-overlapping cues", () => {
  const srt = buildSrtFromSegments([
    { text: "First sentence.", startMs: 0, endMs: 1800 },
    { text: "Second sentence.", startMs: 1500, endMs: 3600 },
  ]);

  assert.ok(srt.includes("1\n00:00:00,000 --> 00:00:01,800\nFirst sentence."));
  // Overlapping startMs (1500) is clamped >= prior endMs (1800)
  assert.ok(srt.includes("2\n00:00:01,800 --> 00:00:03,600\nSecond sentence."));

  // Fallback when segments are empty (e.g. edited entry)
  const fallbackSrt = buildSrtFromEntry({
    text: "Sentence one. Sentence two.",
    segments: [],
    audioDurationMs: 6000,
  });
  assert.ok(fallbackSrt.includes("1\n00:00:00,000 -->"));
  assert.ok(fallbackSrt.includes("Sentence two."));
});

test("session export builders generate TXT, Markdown, and combined SRT", () => {
  const session = {
    title: "Meeting Notes",
    language: "en-US",
    entries: [
      {
        id: "1",
        text: "Welcome everyone.",
        language: "en-US",
        audioDurationMs: 2000,
        createdAt: 1700000000000,
        segments: [{ text: "Welcome everyone.", startMs: 0, endMs: 1800 }],
      },
      {
        id: "2",
        text: "Let us begin.",
        language: "en-US",
        audioDurationMs: 2000,
        createdAt: 1700000010000,
        segments: [{ text: "Let us begin.", startMs: 0, endMs: 1500 }],
      },
    ],
  };

  assert.equal(buildSessionTextExport(session), "Welcome everyone.\n\nLet us begin.");

  const md = buildSessionMarkdownExport(session);
  assert.ok(md.startsWith("# Meeting Notes"));
  assert.ok(md.includes("## Take 1 (EN-US · 00:02)"));
  assert.ok(md.includes("Let us begin."));

  const combinedSrt = buildSessionSrtExport(session);
  assert.ok(combinedSrt.includes("1\n00:00:00,000 --> 00:00:01,800\nWelcome everyone."));
  assert.ok(combinedSrt.includes("2\n00:00:02,500 --> 00:00:04,000\nLet us begin."));
});
