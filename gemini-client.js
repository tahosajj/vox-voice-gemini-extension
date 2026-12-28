/**
 * Gemini Interactions REST API client for Vox.
 * Uses stable v1 /interactions for chat and v1beta /interactions for
 * gemini-transcribe-1 and gemini-3.8-flash-lite-tts.
 */

const CHAT_ENDPOINT = "https://generativelanguage.googleapis.com/v1/interactions";
const BETA_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/interactions";
const API_REVISION = "2026-05-20";

export const GEMINI_MODELS = {
  "gemini-helium": {
    id: "gemini-helium",
    label: "Gemini Helium",
    shortLabel: "Helium",
    description: "Fast, token-efficient everyday default",
    thinkingMap: {
      fast: "minimal",
      balanced: "medium",
      deep: "high",
    },
  },
  "gemini-3.5-flash-lite": {
    id: "gemini-3.5-flash-lite",
    label: "Gemini 3.5 Flash-Lite",
    shortLabel: "Flash-Lite",
    description: "Fastest & lowest cost",
    thinkingMap: {
      fast: "minimal",
      balanced: "low",
      deep: "high",
    },
  },
  "gemini-4-neon": {
    id: "gemini-4-neon",
    label: "Gemini 4 Neon",
    shortLabel: "4 Neon",
    description: "Frontier intelligence, fast completion",
    thinkingMap: {
      fast: "low",
      balanced: "medium",
      deep: "high",
    },
  },
  "gemini-4-carbon": {
    id: "gemini-4-carbon",
    label: "Gemini 4 Carbon",
    shortLabel: "4 Carbon",
    description: "Deepest reasoning for hard questions",
    thinkingMap: {
      fast: "low",
      balanced: "medium",
      deep: "high",
    },
  },
};

export const TTS_VOICES = [
  { id: "Kore", label: "Kore — Firm" },
  { id: "Puck", label: "Puck — Upbeat" },
  { id: "Zephyr", label: "Zephyr — Bright" },
  { id: "Aoede", label: "Aoede — Breezy" },
  { id: "Charon", label: "Charon — Informative" },
  { id: "Achird", label: "Achird — Friendly" },
  { id: "Vindemiatrix", label: "Vindemiatrix — Gentle" },
];

export function resolveThinkingLevel(modelId, depth = "fast") {
  const spec = GEMINI_MODELS[modelId] || GEMINI_MODELS["gemini-helium"];
  return spec.thinkingMap[depth] || spec.thinkingMap.fast;
}

function buildHeaders(apiKey) {
  return {
    "Content-Type": "application/json",
    "x-goog-api-key": apiKey.trim(),
    "Api-Revision": API_REVISION,
  };
}

async function parseErrorResponse(response) {
  let raw = "";
  try {
    raw = await response.text();
  } catch {
    raw = "";
  }
  let message = `Gemini API error (${response.status})`;
  let code = null;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      const errObj = parsed.error || parsed;
      if (errObj?.message) message = errObj.message;
      if (errObj?.code) code = errObj.code;
      else if (errObj?.status) code = errObj.status;
    } catch {
      message = raw.slice(0, 240);
    }
  }
  const error = new Error(message);
  error.status = response.status;
  error.code = code;
  return error;
}

export function extractTextFromSteps(steps) {
  if (!Array.isArray(steps)) return "";
  const chunks = [];
  for (const step of steps) {
    if (step?.type !== "model_output" || !Array.isArray(step.content)) continue;
    for (const item of step.content) {
      if (item?.type === "text" && typeof item.text === "string") {
        chunks.push(item.text);
      }
    }
  }
  return chunks.join("");
}

export function extractAudioFromSteps(steps) {
  if (!Array.isArray(steps)) return null;
  let lastAudio = null;
  for (const step of steps) {
    if (step?.type !== "model_output" || !Array.isArray(step.content)) continue;
    for (const item of step.content) {
      if (item?.type === "audio" && item.data) {
        lastAudio = {
          data: item.data,
          mimeType: item.mime_type || "audio/wav",
        };
      }
    }
  }
  return lastAudio;
}

/**
 * Builds stateless Step[] input if a stored previous_interaction_id expired (>24h on free tier).
 */
export function buildStatelessStepsInput(priorMessages, currentContentArray) {
  const steps = [];
  for (const msg of priorMessages || []) {
    if (!msg) continue;
    if (msg.role === "user") {
      const label =
        msg.text?.trim() ||
        (msg.kind === "voice" ? "[User sent an earlier voice message]" : "");
      if (label) {
        steps.push({
          type: "user_input",
          content: [{ type: "text", text: label }],
        });
      }
    } else if (msg.role === "assistant" && msg.text?.trim()) {
      steps.push({
        type: "model_output",
        content: [{ type: "text", text: msg.text }],
      });
    }
  }
  steps.push({
    type: "user_input",
    content: currentContentArray,
  });
  return steps;
}

async function consumeSseStream(response, handlers = {}) {
  if (!response.body) {
    throw new Error("Streaming response body is empty.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let interactionId = null;
  let usage = null;

  const processBlock = (block) => {
    const lines = block.split("\n");
    let eventName = "";
    const dataLines = [];

    for (const line of lines) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }

    if (dataLines.length === 0) return;
    const rawData = dataLines.join("\n").trim();
    if (!rawData || rawData === "[DONE]") return;

    let payload;
    try {
      payload = JSON.parse(rawData);
    } catch {
      return;
    }

    const evtType = payload.event_type || eventName;

    if (evtType === "interaction.created") {
      if (payload.interaction?.id) {
        interactionId = payload.interaction.id;
        handlers.onCreated?.(interactionId, payload.interaction);
      }
    } else if (evtType === "step.delta") {
      const delta = payload.delta;
      if (delta?.type === "text" && typeof delta.text === "string") {
        handlers.onTextDelta?.(delta.text);
      } else if (
        delta?.type === "thought_summary" &&
        typeof delta.content?.text === "string"
      ) {
        handlers.onThoughtDelta?.(delta.content.text);
      }
    } else if (evtType === "interaction.completed") {
      if (payload.interaction?.id) {
        interactionId = payload.interaction.id;
      }
      if (payload.interaction?.usage) {
        usage = payload.interaction.usage;
      }
      handlers.onCompleted?.({
        interactionId,
        usage,
        interaction: payload.interaction,
      });
    } else if (evtType === "error") {
      const msg = payload.error?.message || "Streaming error from Gemini API.";
      const err = new Error(msg);
      err.code = payload.error?.code || "STREAM_ERROR";
      throw err;
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // Normalize CRLF -> LF for consistent framing
    buffer = buffer.replace(/\r\n/g, "\n");

    let sepIndex;
    while ((sepIndex = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, sepIndex).trim();
      buffer = buffer.slice(sepIndex + 2);
      if (block) {
        processBlock(block);
      }
    }
  }

  buffer += decoder.decode();
  buffer = buffer.replace(/\r\n/g, "\n").trim();
  if (buffer) {
    processBlock(buffer);
  }

  return { interactionId, usage };
}

/**
 * Streams a multimodal (audio or text) chat turn via Interactions API v1.
 * Automatically falls back to stateless history if previous_interaction_id expired.
 */
export async function streamChatInteraction({
  apiKey,
  model = "gemini-helium",
  thinkingDepth = "fast",
  systemInstruction = "",
  previousInteractionId = null,
  inputContent,
  fallbackHistory = [],
  signal,
  onCreated,
  onTextDelta,
  onThoughtDelta,
  onCompleted,
}) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error("Please add your Gemini API key in Settings.");
  }

  const thinkingLevel = resolveThinkingLevel(model, thinkingDepth);

  const sendStreamRequest = async (inputPayload, prevId) => {
    const body = {
      model,
      input: inputPayload,
      generation_config: {
        thinking_level: thinkingLevel,
        max_output_tokens: 8192,
      },
      stream: true,
    };

    if (systemInstruction && systemInstruction.trim()) {
      body.system_instruction = systemInstruction.trim();
    }
    if (prevId) {
      body.previous_interaction_id = prevId;
    }

    const response = await fetch(`${CHAT_ENDPOINT}?alt=sse`, {
      method: "POST",
      headers: buildHeaders(apiKey),
      body: JSON.stringify(body),
      signal,
    });

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    return consumeSseStream(response, {
      onCreated,
      onTextDelta,
      onThoughtDelta,
      onCompleted,
    });
  };

  try {
    return await sendStreamRequest(inputContent, previousInteractionId);
  } catch (err) {
    if (err.name === "AbortError") throw err;

    const looksLikeExpiredPrevId =
      previousInteractionId &&
      (err.status === 404 ||
        (err.status === 400 && /previous_interaction_id|interaction/i.test(err.message)));

    if (looksLikeExpiredPrevId) {
      const contentArray = Array.isArray(inputContent)
        ? inputContent
        : [{ type: "text", text: String(inputContent) }];
      const statelessInput = buildStatelessStepsInput(fallbackHistory, contentArray);
      return await sendStreamRequest(statelessInput, null);
    }

    throw err;
  }
}

/**
 * Transcribes spoken audio using Gemini Transcribe 1 (v1beta) in smart mode.
 */
export async function transcribeAudio({ apiKey, base64Audio, mimeType, signal }) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error("Gemini API key is required for transcription.");
  }

  const response = await fetch(BETA_ENDPOINT, {
    method: "POST",
    headers: buildHeaders(apiKey),
    signal,
    body: JSON.stringify({
      model: "gemini-transcribe-1",
      input: [
        {
          type: "audio",
          data: base64Audio,
          mime_type: mimeType || "audio/webm",
        },
      ],
      generation_config: {
        transcription_config: {
          mode: "smart",
        },
      },
    }),
  });

  if (!response.ok) {
    throw await parseErrorResponse(response);
  }

  const data = await response.json();
  return extractTextFromSteps(data.steps).trim();
}

/**
 * Generates high-definition spoken WAV audio via Gemini 3.8 Flash-Lite TTS (v1beta).
 */
export async function synthesizeSpeech({ apiKey, text, voice = "Kore", signal }) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error("Gemini API key is required for Gemini TTS.");
  }

  const trimmed = String(text || "").trim().slice(0, 4000);
  if (!trimmed) {
    throw new Error("Nothing to read aloud.");
  }

  const response = await fetch(BETA_ENDPOINT, {
    method: "POST",
    headers: buildHeaders(apiKey),
    signal,
    body: JSON.stringify({
      model: "gemini-3.8-flash-lite-tts",
      input: [
        {
          type: "user_input",
          content: [
            {
              type: "text",
              text: trimmed,
              annotations: [
                {
                  type: "speech_metadata",
                  style: "clear, warm, natural conversational tone",
                },
              ],
            },
          ],
        },
      ],
      response_format: {
        type: "audio",
        mime_type: "audio/wav",
      },
      generation_config: {
        speech_config: [{ voice: voice || "Kore" }],
      },
    }),
  });

  if (!response.ok) {
    throw await parseErrorResponse(response);
  }

  const data = await response.json();
  const audio = extractAudioFromSteps(data.steps);
  if (!audio?.data) {
    throw new Error("TTS response did not include audio output.");
  }
  return audio;
}

/**
 * Validates an API key cleanly with a tiny non-stored request.
 */
export async function verifyApiKey(apiKey) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error("Please enter an API key.");
  }

  const response = await fetch(CHAT_ENDPOINT, {
    method: "POST",
    headers: buildHeaders(apiKey),
    body: JSON.stringify({
      model: "gemini-3.5-flash-lite",
      input: "Reply with OK.",
      store: false,
      generation_config: {
        thinking_level: "minimal",
        max_output_tokens: 16,
      },
    }),
  });

  if (!response.ok) {
    throw await parseErrorResponse(response);
  }

  return true;
}
