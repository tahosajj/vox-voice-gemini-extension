/**
 * Gemini Interactions REST API client for Vox.
 * Uses stable v1 /interactions for chat and v1beta /interactions for
 * gemini-transcribe-1 and gemini-3.8-flash-lite-tts.
 */

import {
  decodeBase64ToBytes,
  inspectAudioPayload,
  normalizeAudioMimeType,
  sanitizeBase64Audio,
} from "./audio-recorder.js";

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

export function extractJsonPayload(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;

  // 1. Direct JSON parse
  try {
    return JSON.parse(raw);
  } catch {
    // continue
  }

  // 2. Fenced ```json ... ``` or ``` ... ``` block
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fenceRegex.exec(raw)) !== null) {
    try {
      return JSON.parse(match[1].trim());
    } catch {
      // try next fence
    }
  }

  // 3. First balanced { ... } or [ ... ] substring
  const firstObj = raw.indexOf("{");
  const lastObj = raw.lastIndexOf("}");
  if (firstObj !== -1 && lastObj > firstObj) {
    try {
      return JSON.parse(raw.slice(firstObj, lastObj + 1));
    } catch {
      // continue
    }
  }

  const firstArr = raw.indexOf("[");
  const lastArr = raw.lastIndexOf("]");
  if (firstArr !== -1 && lastArr > firstArr) {
    try {
      return JSON.parse(raw.slice(firstArr, lastArr + 1));
    } catch {
      // continue
    }
  }

  return null;
}

async function consumeSseStream(response, handlers = {}) {
  if (!response.body) {
    throw new Error("Streaming response body is empty.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let interactionId = null;
  let status = null;
  let usage = null;
  let fullText = "";

  const functionCallMap = new Map(); // step index -> { id, name, argsText, initialArgs }
  const searchQueries = [];
  const seenQueries = new Set();
  const inspectedUrls = [];
  const seenUrls = new Set();
  const citations = [];
  const seenCitations = new Set();

  const recordSearchQueries = (queries) => {
    if (!Array.isArray(queries)) return;
    const fresh = [];
    for (const q of queries) {
      const cleaned = String(q || "").trim();
      if (cleaned && !seenQueries.has(cleaned)) {
        seenQueries.add(cleaned);
        searchQueries.push(cleaned);
        fresh.push(cleaned);
      }
    }
    if (fresh.length > 0) {
      handlers.onSearchQueries?.(fresh, searchQueries);
    }
  };

  const recordUrlCall = (urls) => {
    if (!Array.isArray(urls)) return;
    const fresh = [];
    for (const u of urls) {
      const cleaned = String(u || "").trim();
      if (cleaned && !seenUrls.has(cleaned)) {
        seenUrls.add(cleaned);
        const entry = { url: cleaned, status: "fetching" };
        inspectedUrls.push(entry);
        fresh.push(entry);
      }
    }
    if (fresh.length > 0) {
      handlers.onUrlInspect?.(fresh, inspectedUrls);
    }
  };

  const recordUrlResult = (results) => {
    if (!Array.isArray(results)) return;
    for (const item of results) {
      const url = String(item?.url || "").trim();
      if (!url) continue;
      const existing = inspectedUrls.find((u) => u.url === url);
      if (existing) {
        existing.status = item.status || "success";
      } else if (!seenUrls.has(url)) {
        seenUrls.add(url);
        inspectedUrls.push({ url, status: item.status || "success" });
      }
    }
    handlers.onUrlResult?.(results, inspectedUrls);
  };

  const recordAnnotations = (annotations) => {
    if (!Array.isArray(annotations)) return;
    for (const ann of annotations) {
      if (ann?.type === "url_citation" && ann.url && !seenCitations.has(ann.url)) {
        seenCitations.add(ann.url);
        citations.push({
          url: ann.url,
          title: ann.title || "",
        });
      }
    }
  };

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
        status = payload.interaction.status || status;
        handlers.onCreated?.(interactionId, payload.interaction);
      }
    } else if (evtType === "interaction.status_update") {
      if (payload.status) {
        status = payload.status;
      }
    } else if (evtType === "step.start") {
      const step = payload.step;
      const idx = payload.index ?? 0;
      if (step?.type === "function_call") {
        functionCallMap.set(idx, {
          id: step.id || `call_${idx}`,
          name: step.name || "",
          argsText: "",
          initialArgs: step.arguments || null,
        });
      } else if (step?.type === "google_search_call") {
        recordSearchQueries(step.arguments?.queries);
      } else if (step?.type === "url_context_call") {
        recordUrlCall(step.arguments?.urls);
      }
    } else if (evtType === "step.delta") {
      const delta = payload.delta;
      const idx = payload.index ?? 0;

      if (delta?.type === "text" && typeof delta.text === "string") {
        fullText += delta.text;
        handlers.onTextDelta?.(delta.text);
      } else if (
        delta?.type === "thought_summary" &&
        typeof delta.content?.text === "string"
      ) {
        handlers.onThoughtDelta?.(delta.content.text);
      } else if (delta?.type === "arguments_delta" && typeof delta.arguments === "string") {
        const fc = functionCallMap.get(idx);
        if (fc) {
          fc.argsText += delta.arguments;
        } else {
          functionCallMap.set(idx, {
            id: `call_${idx}`,
            name: "",
            argsText: delta.arguments,
            initialArgs: null,
          });
        }
      } else if (delta?.type === "google_search_call") {
        recordSearchQueries(delta.arguments?.queries);
      } else if (delta?.type === "url_context_call") {
        recordUrlCall(delta.arguments?.urls);
      } else if (delta?.type === "url_context_result") {
        recordUrlResult(delta.result);
      } else if (delta?.type === "text_annotation_delta") {
        recordAnnotations(delta.annotations);
      }
    } else if (evtType === "interaction.completed") {
      if (payload.interaction?.id) {
        interactionId = payload.interaction.id;
      }
      if (payload.interaction?.status) {
        status = payload.interaction.status;
      }
      if (payload.interaction?.usage) {
        usage = payload.interaction.usage;
      }
      handlers.onCompleted?.({
        interactionId,
        status,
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

  const pendingFunctionCalls = [];
  for (const fc of functionCallMap.values()) {
    let parsedArgs = {};
    if (fc.argsText.trim()) {
      try {
        parsedArgs = JSON.parse(fc.argsText);
      } catch {
        parsedArgs = fc.initialArgs || {};
      }
    } else if (fc.initialArgs && typeof fc.initialArgs === "object") {
      parsedArgs = fc.initialArgs;
    }
    if (fc.name) {
      pendingFunctionCalls.push({
        id: fc.id,
        name: fc.name,
        arguments: parsedArgs,
      });
    }
  }

  return {
    interactionId,
    status,
    usage,
    fullText,
    pendingFunctionCalls,
    searchQueries,
    inspectedUrls,
    citations,
  };
}

/**
 * Streams a multimodal (audio or text) chat turn via Interactions API v1.
 * Supports optional custom function calling loop and automatic stateless history fallback.
 */
export async function streamChatInteraction({
  apiKey,
  model = "gemini-helium",
  thinkingDepth = "fast",
  systemInstruction = "",
  previousInteractionId = null,
  inputContent,
  fallbackHistory = [],
  tools = null,
  toolExecutors = null,
  maxToolRounds = 4,
  signal,
  onCreated,
  onTextDelta,
  onThoughtDelta,
  onToolStatus,
  onCompleted,
}) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error("Please add your Gemini API key in Settings.");
  }

  const thinkingLevel = resolveThinkingLevel(model, thinkingDepth);
  const hasTools = Array.isArray(tools) && tools.length > 0;

  const sanitizeInputAudio = (payload) => {
    if (!Array.isArray(payload)) return payload;
    return payload.map((item) => {
      if (!item || typeof item !== "object") return item;
      if (item.type === "audio" && typeof item.data === "string") {
        return {
          ...item,
          data: sanitizeBase64Audio(item.data),
          mime_type: normalizeAudioMimeType(item.mime_type || "audio/wav"),
        };
      }
      if (Array.isArray(item.content)) {
        return {
          ...item,
          content: sanitizeInputAudio(item.content),
        };
      }
      return item;
    });
  };

  const sendStreamRequest = async (inputPayload, prevId, forwardCompleted = true) => {
    const body = {
      model,
      input: sanitizeInputAudio(inputPayload),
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
    if (hasTools) {
      body.tools = tools;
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
      onCompleted: forwardCompleted ? onCompleted : undefined,
    });
  };

  let firstResult;
  try {
    firstResult = await sendStreamRequest(inputContent, previousInteractionId, !hasTools);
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
      firstResult = await sendStreamRequest(statelessInput, null, !hasTools);
    } else {
      throw err;
    }
  }

  let current = firstResult;
  let round = 0;

  while (
    hasTools &&
    toolExecutors &&
    current?.pendingFunctionCalls?.length > 0 &&
    round < maxToolRounds
  ) {
    round++;
    const resultSteps = [];
    for (const fc of current.pendingFunctionCalls) {
      const executor = toolExecutors[fc.name];
      let output;
      if (!executor) {
        output = { error: `Unknown tool: ${fc.name}` };
      } else {
        onToolStatus?.({ phase: "start", name: fc.name, arguments: fc.arguments });
        try {
          output = await executor(fc.arguments || {}, (progressText) => {
            onToolStatus?.({
              phase: "progress",
              name: fc.name,
              message: progressText,
            });
          });
          onToolStatus?.({ phase: "done", name: fc.name, output });
        } catch (toolErr) {
          if (toolErr.name === "AbortError") throw toolErr;
          output = { error: toolErr.message || "Tool execution failed." };
          onToolStatus?.({ phase: "error", name: fc.name, message: output.error });
        }
      }

      resultSteps.push({
        type: "function_result",
        name: fc.name,
        call_id: fc.id,
        result: [{ type: "text", text: JSON.stringify(output) }],
      });
    }

    current = await sendStreamRequest(resultSteps, current.interactionId, false);
  }

  if (hasTools) {
    onCompleted?.({
      interactionId: current.interactionId,
      status: current.status,
      usage: current.usage,
    });
  }

  return current;
}

/**
 * Runs a non-streaming structured JSON interaction on Interactions API v1.
 */
export async function runStructuredJsonInteraction({
  apiKey,
  model = "gemini-helium",
  thinkingDepth = "fast",
  systemInstruction = "",
  prompt,
  schema,
  maxOutputTokens = 8192,
  signal,
}) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error("Gemini API key is required.");
  }

  const thinkingLevel = resolveThinkingLevel(model, thinkingDepth);
  const body = {
    model,
    input: prompt,
    store: false,
    generation_config: {
      thinking_level: thinkingLevel,
      max_output_tokens: maxOutputTokens,
    },
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema,
    },
  };

  if (systemInstruction && systemInstruction.trim()) {
    body.system_instruction = systemInstruction.trim();
  }

  const response = await fetch(CHAT_ENDPOINT, {
    method: "POST",
    headers: buildHeaders(apiKey),
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    throw await parseErrorResponse(response);
  }

  const data = await response.json();
  const text = extractTextFromSteps(data.steps).trim();
  const parsed = extractJsonPayload(text);
  return { text, parsed, usage: data.usage || null };
}

/**
 * Runs a streaming Gemini interaction grounded with Google Search + URL Context
 * to inspect live websites, job portals, ATS boards, and social media accounts.
 */
export async function runGroundedSearchInteraction({
  apiKey,
  model = "gemini-helium",
  thinkingDepth = "balanced",
  systemInstruction = "",
  prompt,
  responseSchema = null,
  signal,
  onSearchQueries,
  onUrlInspect,
  onUrlResult,
  onThoughtDelta,
  onTextDelta,
}) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error("Gemini API key is required.");
  }

  const thinkingLevel = resolveThinkingLevel(model, thinkingDepth);

  const execute = async (includeSchema) => {
    const body = {
      model,
      input: prompt,
      store: false,
      tools: [{ type: "google_search" }, { type: "url_context" }],
      generation_config: {
        thinking_level: thinkingLevel,
        max_output_tokens: 8192,
      },
      stream: true,
    };

    if (systemInstruction && systemInstruction.trim()) {
      body.system_instruction = systemInstruction.trim();
    }

    if (includeSchema && responseSchema) {
      body.response_format = {
        type: "text",
        mime_type: "application/json",
        schema: responseSchema,
      };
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
      onSearchQueries,
      onUrlInspect,
      onUrlResult,
      onThoughtDelta,
      onTextDelta,
    });
  };

  let streamResult;
  try {
    streamResult = await execute(Boolean(responseSchema));
  } catch (err) {
    if (err.name === "AbortError") throw err;
    // Some models do not yet allow response_format combined with built-in tools; retry cleanly without schema
    if (responseSchema && (err.status === 400 || err.status === 422)) {
      streamResult = await execute(false);
    } else {
      throw err;
    }
  }

  let parsed = extractJsonPayload(streamResult.fullText);

  if (!parsed && responseSchema && streamResult.fullText.trim()) {
    try {
      const normalized = await runStructuredJsonInteraction({
        apiKey,
        model: "gemini-3.5-flash-lite",
        thinkingDepth: "minimal",
        systemInstruction:
          "Extract all job records from the provided text into the exact JSON schema. Never invent fields or URLs not present in the input.",
        prompt: streamResult.fullText,
        schema: responseSchema,
        signal,
      });
      parsed = normalized.parsed;
    } catch {
      // keep null if normalization fails
    }
  }

  return {
    text: streamResult.fullText,
    parsed,
    searchQueries: streamResult.searchQueries,
    inspectedUrls: streamResult.inspectedUrls,
    citations: streamResult.citations,
    usage: streamResult.usage,
  };
}

async function transcribeViaMultimodalFallback({ apiKey, base64Audio, mimeType, signal }) {
  const response = await fetch(CHAT_ENDPOINT, {
    method: "POST",
    headers: buildHeaders(apiKey),
    signal,
    body: JSON.stringify({
      model: "gemini-3.5-flash-lite",
      store: false,
      system_instruction:
        "You are a precise speech-to-text transcriber. Output ONLY the clean, punctuated transcript of the spoken words in the audio. Do not answer the speaker or add any commentary. If there is no intelligible human speech, output an empty string.",
      input: [
        {
          type: "text",
          text: "Transcribe the spoken words in this audio clip accurately.",
        },
        {
          type: "audio",
          data: base64Audio,
          mime_type: mimeType,
        },
      ],
      generation_config: {
        thinking_level: "minimal",
        max_output_tokens: 2048,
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
 * Transcribes spoken audio using Gemini Transcribe 1 (v1beta) in smart mode,
 * with automatic fallback to Gemini 3.5 Flash-Lite inline audio transcription if
 * Transcribe 1 rejects an otherwise valid audio container/stream.
 */
export async function transcribeAudio({ apiKey, base64Audio, mimeType, signal }) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error("Gemini API key is required for transcription.");
  }

  const cleanBase64 = sanitizeBase64Audio(base64Audio);
  const cleanMime = normalizeAudioMimeType(mimeType || "audio/wav");
  const audioBytes = decodeBase64ToBytes(cleanBase64);
  const check = inspectAudioPayload(audioBytes, cleanMime);
  if (!check.valid) {
    const err = new Error(
      check.reason || "Unable to process input: the audio data is empty or malformed."
    );
    err.code = "INVALID_AUDIO";
    throw err;
  }

  try {
    const response = await fetch(BETA_ENDPOINT, {
      method: "POST",
      headers: buildHeaders(apiKey),
      signal,
      body: JSON.stringify({
        model: "gemini-transcribe-1",
        input: [
          {
            type: "audio",
            data: cleanBase64,
            mime_type: cleanMime,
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
  } catch (err) {
    if (err.name === "AbortError") throw err;
    if (err.status === 401 || err.status === 403 || err.status === 429) {
      throw err;
    }

    const canFallback =
      err.status === 400 ||
      err.status === 404 ||
      (err.status >= 500 && err.status < 600) ||
      /unable to process input|empty, corrupted, or malformed/i.test(err.message || "");
    if (!canFallback) {
      throw err;
    }

    return await transcribeViaMultimodalFallback({
      apiKey,
      base64Audio: cleanBase64,
      mimeType: cleanMime,
      signal,
    });
  }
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
