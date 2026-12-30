/**
 * Pure text formatting, language metadata, word counting, and export builders
 * (.txt, .md, .srt) for Vox Voice Transcriber. Zero external dependencies.
 */

export const SUPPORTED_LANGUAGES = [
  { code: "en-US", label: "English (US)", short: "EN-US", dir: "ltr" },
  { code: "en-GB", label: "English (UK)", short: "EN-GB", dir: "ltr" },
  { code: "ur-PK", label: "Urdu (Pakistan) — اردو", short: "UR-PK", dir: "rtl" },
  { code: "ur-IN", label: "Urdu (India) — اردو", short: "UR-IN", dir: "rtl" },
  { code: "hi-IN", label: "Hindi — हिन्दी", short: "HI-IN", dir: "ltr" },
  { code: "ar-SA", label: "Arabic — العربية", short: "AR-SA", dir: "rtl" },
  { code: "es-ES", label: "Spanish — Español", short: "ES", dir: "ltr" },
  { code: "fr-FR", label: "French — Français", short: "FR", dir: "ltr" },
  { code: "de-DE", label: "German — Deutsch", short: "DE", dir: "ltr" },
  { code: "pt-BR", label: "Portuguese — Português", short: "PT-BR", dir: "ltr" },
  { code: "tr-TR", label: "Turkish — Türkçe", short: "TR", dir: "ltr" },
  { code: "zh-CN", label: "Chinese — 中文", short: "ZH", dir: "ltr" },
  { code: "ja-JP", label: "Japanese — 日本語", short: "JA", dir: "ltr" },
  { code: "ko-KR", label: "Korean — 한국어", short: "KO", dir: "ltr" },
  { code: "auto", label: "Browser Default", short: "Auto", dir: "auto" },
];

const RTL_LANG_PREFIXES = new Set(["ur", "ar", "fa", "he", "ps", "sd", "ug"]);

export function getLanguageMeta(code) {
  const found = SUPPORTED_LANGUAGES.find((lang) => lang.code === code);
  if (found) return found;
  return {
    code: code || "auto",
    label: code || "Browser Default",
    short: (code || "Auto").toUpperCase(),
    dir: isRtlLanguage(code) ? "rtl" : "ltr",
  };
}

export function isRtlLanguage(code) {
  const prefix = String(code || "")
    .trim()
    .toLowerCase()
    .split("-")[0];
  return RTL_LANG_PREFIXES.has(prefix);
}

export function countWords(text) {
  const cleaned = String(text || "").trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).filter(Boolean).length;
}

export function cleanTranscriptText(
  text,
  { autoCapitalize = true, isRtl = false } = {}
) {
  let out = String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!out) return "";

  if (!isRtl) {
    out = out.replace(/\s+([,.;!?])/g, "$1");
    if (autoCapitalize) {
      out = out.replace(/(^|[.!?]\s+|\n)([a-z])/g, (_, prefix, ch) => {
        return `${prefix}${ch.toUpperCase()}`;
      });
    }
  }

  return out;
}

export function joinTranscriptParts(
  existingText,
  additionText,
  { autoCapitalize = true, isRtl = false } = {}
) {
  const left = String(existingText || "").trim();
  const right = String(additionText || "").trim();
  if (!left) return cleanTranscriptText(right, { autoCapitalize, isRtl });
  if (!right) return cleanTranscriptText(left, { autoCapitalize, isRtl });

  const needsSpace = !/[\s\n]$/.test(left);
  const combined = needsSpace ? `${left} ${right}` : `${left}${right}`;
  return cleanTranscriptText(combined, { autoCapitalize, isRtl });
}

export function formatClockTimestamp(ms) {
  const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function formatSrtTimestamp(ms) {
  const safeMs = Math.max(0, Math.round(ms || 0));
  const hrs = Math.floor(safeMs / 3600000);
  const mins = Math.floor((safeMs % 3600000) / 60000);
  const secs = Math.floor((safeMs % 60000) / 1000);
  const millis = safeMs % 1000;
  return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(
    secs
  ).padStart(2, "0")},${String(millis).padStart(3, "0")}`;
}

function normalizeSegmentsForSrt(segments, fallbackText = "", durationMs = 0) {
  const validSegments = Array.isArray(segments)
    ? segments
        .map((seg) => ({
          text: String(seg?.text || "").trim(),
          startMs: Math.max(0, Number(seg?.startMs) || 0),
          endMs: Math.max(0, Number(seg?.endMs) || 0),
        }))
        .filter((seg) => seg.text.length > 0)
    : [];

  if (validSegments.length > 0) {
    let cursor = 0;
    return validSegments.map((seg) => {
      const start = Math.max(cursor, seg.startMs);
      const minEnd = start + Math.max(800, Math.min(4000, seg.text.length * 65));
      const end = seg.endMs > start + 250 ? seg.endMs : minEnd;
      cursor = end;
      return { text: seg.text, startMs: start, endMs: end };
    });
  }

  const text = String(fallbackText || "").trim();
  if (!text) return [];

  // Split fallback text into subtitle-sized chunks
  const rawSentences = text
    .split(/(?<=[.!?۔\n])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const chunks = rawSentences.length > 0 ? rawSentences : [text];
  const totalMs = Math.max(chunks.length * 2500, Number(durationMs) || 0);
  const totalChars = chunks.reduce((sum, c) => sum + c.length, 0) || 1;

  let cursor = 0;
  return chunks.map((chunk, idx) => {
    const share = Math.max(1000, Math.round((chunk.length / totalChars) * totalMs));
    const start = cursor;
    const end = idx === chunks.length - 1 ? Math.max(start + 1000, totalMs) : start + share;
    cursor = end;
    return { text: chunk, startMs: start, endMs: end };
  });
}

export function buildSrtFromSegments(segments, fallbackText = "", durationMs = 0) {
  const cues = normalizeSegmentsForSrt(segments, fallbackText, durationMs);
  return cues
    .map((cue, idx) => {
      return `${idx + 1}\n${formatSrtTimestamp(cue.startMs)} --> ${formatSrtTimestamp(
        cue.endMs
      )}\n${cue.text}`;
    })
    .join("\n\n");
}

export function buildSrtFromEntry(entry) {
  if (!entry) return "";
  return buildSrtFromSegments(entry.segments, entry.text, entry.audioDurationMs);
}

export function buildSessionTextExport(session) {
  const entries = (session?.entries || []).filter((e) => String(e?.text || "").trim());
  return entries.map((e) => String(e.text).trim()).join("\n\n");
}

export function buildSessionMarkdownExport(session) {
  const title = session?.title || "Vox Transcription";
  const entries = (session?.entries || []).filter((e) => String(e?.text || "").trim());
  if (entries.length === 0) return `# ${title}\n`;

  const lines = [`# ${title}`, ""];
  entries.forEach((entry, index) => {
    const langMeta = getLanguageMeta(entry.language || session.language);
    const timeLabel = entry.createdAt
      ? new Date(entry.createdAt).toLocaleString()
      : "";
    const durLabel = entry.audioDurationMs
      ? ` · ${formatClockTimestamp(entry.audioDurationMs)}`
      : "";
    lines.push(
      `## Take ${index + 1} (${langMeta.short}${durLabel})${
        timeLabel ? ` — ${timeLabel}` : ""
      }`
    );
    lines.push("");
    lines.push(String(entry.text).trim());
    lines.push("");
  });
  return lines.join("\n");
}

export function buildSessionSrtExport(session) {
  const entries = (session?.entries || []).filter((e) => String(e?.text || "").trim());
  if (entries.length === 0) return "";

  const allCues = [];
  let offsetMs = 0;

  for (const entry of entries) {
    const cues = normalizeSegmentsForSrt(
      entry.segments,
      entry.text,
      entry.audioDurationMs
    );
    let maxEnd = 0;
    for (const cue of cues) {
      allCues.push({
        text: cue.text,
        startMs: offsetMs + cue.startMs,
        endMs: offsetMs + cue.endMs,
      });
      if (cue.endMs > maxEnd) maxEnd = cue.endMs;
    }
    const entrySpan = Math.max(maxEnd, Number(entry.audioDurationMs) || 0);
    offsetMs += entrySpan + 500;
  }

  return allCues
    .map((cue, idx) => {
      return `${idx + 1}\n${formatSrtTimestamp(cue.startMs)} --> ${formatSrtTimestamp(
        cue.endMs
      )}\n${cue.text}`;
    })
    .join("\n\n");
}
