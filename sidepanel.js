import {
  DEFAULT_SETTINGS,
  DEFAULT_SYSTEM_INSTRUCTION,
  createConversation,
  deleteAudioClips,
  getAudioClip,
  loadConversations,
  loadSettings,
  saveAudioClip,
  saveConversations,
  saveSettings,
  setActiveConversationId,
} from "./storage.js";
import {
  VoiceRecorder,
  checkMicrophonePermission,
  formatDuration,
} from "./audio-recorder.js";
import {
  GEMINI_MODELS,
  streamChatInteraction,
  synthesizeSpeech,
  transcribeAudio,
  verifyApiKey,
} from "./gemini-client.js";
import { renderMarkdownToHtml, stripMarkdownForSpeech } from "./markdown.js";

// --- State ---
let settings = { ...DEFAULT_SETTINGS };
let conversations = [];
let activeConversationId = null;
let micPermissionState = "unknown";
let isStreaming = false;
let activeStreamController = null;
let activeAudioPlayback = null; // { audioEl, btnEl, progressEl, url, messageId }
let activeSpeechMsgId = null;

const recorder = new VoiceRecorder();
const clipUrlCache = new Map(); // messageId -> objectURL

// --- DOM References ---
const els = {
  quickModelSelect: document.getElementById("quick-model-select"),
  historyBtn: document.getElementById("history-btn"),
  newChatBtn: document.getElementById("new-chat-btn"),
  settingsBtn: document.getElementById("settings-btn"),

  chatScroll: document.getElementById("chat-scroll"),
  emptyState: document.getElementById("empty-state"),
  apiSetupCard: document.getElementById("api-setup-card"),
  inlineApiKey: document.getElementById("inline-api-key"),
  inlineSaveKeyBtn: document.getElementById("inline-save-key-btn"),
  inlineKeyStatus: document.getElementById("inline-key-status"),
  micSetupCard: document.getElementById("mic-setup-card"),
  openMicSetupBtn: document.getElementById("open-mic-setup-btn"),
  starterGroup: document.getElementById("starter-group"),
  heroRecordBtn: document.getElementById("hero-record-btn"),
  messagesList: document.getElementById("messages-list"),

  composerError: document.getElementById("composer-error"),
  composerErrorText: document.getElementById("composer-error-text"),
  composerErrorAction: document.getElementById("composer-error-action"),
  composerErrorClose: document.getElementById("composer-error-close"),

  composerIdle: document.getElementById("composer-idle"),
  textInput: document.getElementById("text-input"),
  sendBtn: document.getElementById("send-btn"),
  stopStreamBtn: document.getElementById("stop-stream-btn"),
  recordBtn: document.getElementById("record-btn"),

  composerRecording: document.getElementById("composer-recording"),
  recTimer: document.getElementById("rec-timer"),
  waveformCanvas: document.getElementById("waveform-canvas"),
  recCancelBtn: document.getElementById("rec-cancel-btn"),
  recDictateBtn: document.getElementById("rec-dictate-btn"),
  recSendBtn: document.getElementById("rec-send-btn"),
  composerHint: document.getElementById("composer-hint"),

  drawerBackdrop: document.getElementById("drawer-backdrop"),
  settingsDrawer: document.getElementById("settings-drawer"),
  closeSettingsBtn: document.getElementById("close-settings-btn"),
  settingsApiKey: document.getElementById("settings-api-key"),
  toggleKeyVisBtn: document.getElementById("toggle-key-vis-btn"),
  testKeyBtn: document.getElementById("test-key-btn"),
  settingsKeyStatus: document.getElementById("settings-key-status"),
  settingsModel: document.getElementById("settings-model"),
  thinkingSegmented: document.getElementById("thinking-segmented"),
  settingsAutoTranscribe: document.getElementById("settings-auto-transcribe"),
  settingsReadAloud: document.getElementById("settings-read-aloud"),
  ttsVoiceGroup: document.getElementById("tts-voice-group"),
  settingsTtsVoice: document.getElementById("settings-tts-voice"),
  themeSegmented: document.getElementById("theme-segmented"),
  settingsSystemInstruction: document.getElementById("settings-system-instruction"),
  resetSystemBtn: document.getElementById("reset-system-btn"),
  settingsMicState: document.getElementById("settings-mic-state"),
  settingsMicBtn: document.getElementById("settings-mic-btn"),
  saveSettingsBtn: document.getElementById("save-settings-btn"),

  historyDrawer: document.getElementById("history-drawer"),
  closeHistoryBtn: document.getElementById("close-history-btn"),
  historyList: document.getElementById("history-list"),
  clearHistoryBtn: document.getElementById("clear-history-btn"),
};

// --- Helpers ---
function makeId(prefix = "msg") {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function getActiveConversation() {
  return conversations.find((c) => c.id === activeConversationId) || null;
}

function ensureActiveConversation() {
  let conv = getActiveConversation();
  if (!conv) {
    conv = createConversation(settings.model);
    conversations.unshift(conv);
    activeConversationId = conv.id;
  }
  return conv;
}

function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === "light" || theme === "dark") {
    root.setAttribute("data-theme", theme);
  } else {
    root.removeAttribute("data-theme");
  }
}

function scrollToBottom() {
  requestAnimationFrame(() => {
    els.chatScroll.scrollTop = els.chatScroll.scrollHeight;
  });
}

function autoResizeTextarea() {
  const ta = els.textInput;
  ta.style.height = "auto";
  ta.style.height = `${Math.min(120, ta.scrollHeight)}px`;
  updateComposerButtons();
}

function updateComposerButtons() {
  const hasText = els.textInput.value.trim().length > 0;
  els.sendBtn.classList.toggle("hidden", !hasText || isStreaming);
  els.stopStreamBtn.classList.toggle("hidden", !isStreaming);
  els.recordBtn.classList.toggle("hidden", isStreaming);
}

function setHint(text) {
  els.composerHint.textContent = text;
}

function showBanner(text, { actionLabel, onAction } = {}) {
  els.composerErrorText.textContent = text;
  if (actionLabel && onAction) {
    els.composerErrorAction.textContent = actionLabel;
    els.composerErrorAction.classList.remove("hidden");
    els.composerErrorAction.onclick = () => {
      hideBanner();
      onAction();
    };
  } else {
    els.composerErrorAction.classList.add("hidden");
    els.composerErrorAction.onclick = null;
  }
  els.composerError.classList.remove("hidden");
}

function hideBanner() {
  els.composerError.classList.add("hidden");
}

function formatRelativeTime(ts) {
  const diffSec = Math.max(0, Math.floor((Date.now() - (ts || Date.now())) / 1000));
  if (diffSec < 60) return "Just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString();
}

function deriveTitle(text) {
  const cleaned = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "Voice conversation";
  return cleaned.length > 44 ? `${cleaned.slice(0, 44)}…` : cleaned;
}

// --- Permissions Helper ---
async function refreshMicPermission() {
  micPermissionState = await checkMicrophonePermission();
  const badge = els.settingsMicState;
  badge.classList.remove("granted", "denied");

  if (micPermissionState === "granted") {
    badge.textContent = "Granted";
    badge.classList.add("granted");
  } else if (micPermissionState === "denied") {
    badge.textContent = "Blocked (click Mic Setup)";
    badge.classList.add("denied");
  } else {
    badge.textContent = "Not yet granted";
  }

  renderEmptyStateVisibility();
}

function openPermissionsTab() {
  chrome.tabs.create({ url: chrome.runtime.getURL("permissions.html") });
}

// --- Waveform Canvas Renderer ---
function drawWaveform(levels) {
  const canvas = els.waveformCanvas;
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(120, Math.floor(rect.width));
  const height = Math.max(24, Math.floor(rect.height));

  if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
    canvas.width = width * dpr;
    canvas.height = height * dpr;
  }

  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const count = levels.length;
  const gap = 3;
  const barWidth = Math.max(2, (width - gap * (count - 1)) / count);
  const accent =
    getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() ||
    "#d94e28";

  ctx.fillStyle = accent;
  for (let i = 0; i < count; i++) {
    const level = levels[i] || 0.08;
    const barH = Math.max(4, level * (height - 4));
    const x = i * (barWidth + gap);
    const y = (height - barH) / 2;
    const r = Math.min(barWidth / 2, 2);
    ctx.beginPath();
    ctx.roundRect(x, y, barWidth, barH, r);
    ctx.fill();
  }
}

// --- Audio Playback (Voice Clips + Read Aloud) ---
function stopAnyPlayback() {
  if (activeAudioPlayback) {
    try {
      activeAudioPlayback.audioEl.pause();
    } catch {
      // ignore
    }
    activeAudioPlayback.btnEl?.setAttribute("data-playing", "false");
    if (activeAudioPlayback.btnEl) {
      activeAudioPlayback.btnEl.innerHTML = playSvg();
    }
    if (activeAudioPlayback.progressEl) {
      activeAudioPlayback.progressEl.style.width = "0%";
    }
    activeAudioPlayback = null;
  }
  if (window.speechSynthesis) {
    window.speechSynthesis.cancel();
  }
  if (activeSpeechMsgId) {
    const prevBtn = document.querySelector(`[data-speak-msg="${activeSpeechMsgId}"]`);
    if (prevBtn) prevBtn.classList.remove("active");
    activeSpeechMsgId = null;
  }
}

function playSvg() {
  return `<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="7 4 20 12 7 20 7 4"/></svg>`;
}

function pauseSvg() {
  return `<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>`;
}

async function toggleVoiceClipPlayback(messageId, btnEl, progressEl) {
  if (activeAudioPlayback && activeAudioPlayback.messageId === messageId) {
    const audio = activeAudioPlayback.audioEl;
    if (!audio.paused) {
      audio.pause();
      btnEl.innerHTML = playSvg();
      return;
    }
    audio.play().catch(() => {});
    btnEl.innerHTML = pauseSvg();
    return;
  }

  stopAnyPlayback();

  let url = clipUrlCache.get(messageId);
  if (!url) {
    const blob = await getAudioClip(messageId);
    if (!blob) {
      btnEl.disabled = true;
      return;
    }
    url = URL.createObjectURL(blob);
    clipUrlCache.set(messageId, url);
  }

  const audio = new Audio(url);
  activeAudioPlayback = { audioEl: audio, btnEl, progressEl, url, messageId };
  btnEl.innerHTML = pauseSvg();

  audio.ontimeupdate = () => {
    if (audio.duration && progressEl) {
      const pct = Math.min(100, (audio.currentTime / audio.duration) * 100);
      progressEl.style.width = `${pct}%`;
    }
  };
  audio.onended = () => {
    btnEl.innerHTML = playSvg();
    if (progressEl) progressEl.style.width = "0%";
    activeAudioPlayback = null;
  };
  audio.onerror = () => {
    btnEl.innerHTML = playSvg();
    activeAudioPlayback = null;
  };
  audio.play().catch(() => {
    btnEl.innerHTML = playSvg();
    activeAudioPlayback = null;
  });
}

async function speakAssistantMessage(msg, btnEl, forceMode = null) {
  const wasSame = activeSpeechMsgId === msg.id;
  stopAnyPlayback();
  if (wasSame) return;

  const plain = stripMarkdownForSpeech(msg.text);
  if (!plain) return;

  const mode = forceMode || (settings.readAloud === "gemini" ? "gemini" : "browser");
  activeSpeechMsgId = msg.id;
  if (btnEl) btnEl.classList.add("active");

  if (mode === "gemini" && settings.apiKey) {
    try {
      setHint("Generating Gemini voice reply…");
      const { data, mimeType } = await synthesizeSpeech({
        apiKey: settings.apiKey,
        text: plain,
        voice: settings.ttsVoice || "Kore",
      });
      if (activeSpeechMsgId !== msg.id) return;
      const audio = new Audio(`data:${mimeType};base64,${data}`);
      activeAudioPlayback = { audioEl: audio, btnEl: null, progressEl: null, messageId: msg.id };
      audio.onended = () => {
        if (btnEl) btnEl.classList.remove("active");
        activeSpeechMsgId = null;
        activeAudioPlayback = null;
        setHint("Tap mic to speak · Alt+R shortcut");
      };
      audio.onerror = () => {
        if (btnEl) btnEl.classList.remove("active");
        activeSpeechMsgId = null;
        activeAudioPlayback = null;
        setHint("Tap mic to speak · Alt+R shortcut");
      };
      setHint("Playing Gemini voice…");
      await audio.play();
      return;
    } catch (err) {
      // Gracefully fall back to browser speech synthesis if Gemini TTS fails
      console.warn("[Vox] Gemini TTS fallback to browser speech:", err);
      setHint("Tap mic to speak · Alt+R shortcut");
    }
  }

  if (window.speechSynthesis) {
    const utter = new SpeechSynthesisUtterance(plain);
    utter.rate = 1.03;
    utter.onend = () => {
      if (btnEl) btnEl.classList.remove("active");
      if (activeSpeechMsgId === msg.id) activeSpeechMsgId = null;
    };
    utter.onerror = () => {
      if (btnEl) btnEl.classList.remove("active");
      if (activeSpeechMsgId === msg.id) activeSpeechMsgId = null;
    };
    window.speechSynthesis.speak(utter);
  }
}

// --- Rendering ---
function renderEmptyStateVisibility() {
  const conv = getActiveConversation();
  const hasMessages = Boolean(conv && conv.messages.length > 0);
  els.emptyState.classList.toggle("hidden", hasMessages);
  els.messagesList.classList.toggle("hidden", !hasMessages);

  if (!hasMessages) {
    const hasKey = Boolean(settings.apiKey && settings.apiKey.trim());
    const micBlocked = micPermissionState === "denied";
    els.apiSetupCard.classList.toggle("hidden", hasKey);
    els.micSetupCard.classList.toggle("hidden", !micBlocked);
    els.starterGroup.classList.toggle("hidden", !hasKey || micBlocked);
  }
}

function buildMessageElement(msg, { streaming = false } = {}) {
  const wrapper = document.createElement("div");
  wrapper.className = `message ${msg.role}`;
  wrapper.dataset.msgId = msg.id;

  if (msg.role === "user") {
    const bubble = document.createElement("div");
    bubble.className = "user-bubble";

    if (msg.kind === "voice") {
      const player = document.createElement("div");
      player.className = "voice-player";

      const playBtn = document.createElement("button");
      playBtn.type = "button";
      playBtn.className = "voice-play-btn";
      playBtn.setAttribute("aria-label", "Play recorded voice clip");
      playBtn.innerHTML = playSvg();

      const track = document.createElement("div");
      track.className = "voice-track";
      const progress = document.createElement("div");
      progress.className = "voice-progress";
      track.appendChild(progress);

      const dur = document.createElement("span");
      dur.className = "voice-duration";
      dur.textContent = formatDuration(msg.audioDurationMs || 0);

      playBtn.addEventListener("click", () => {
        toggleVoiceClipPlayback(msg.id, playBtn, progress);
      });

      player.appendChild(playBtn);
      player.appendChild(track);
      player.appendChild(dur);
      bubble.appendChild(player);

      const transcriptEl = document.createElement("div");
      transcriptEl.className = "voice-transcript";

      if (msg.transcriptStatus === "pending") {
        transcriptEl.classList.add("pending");
        transcriptEl.textContent = "Transcribing your voice…";
        bubble.appendChild(transcriptEl);
      } else if (msg.text) {
        transcriptEl.textContent = msg.text;
        bubble.appendChild(transcriptEl);
      } else if (msg.transcriptStatus === "error") {
        transcriptEl.classList.add("pending");
        transcriptEl.textContent = "Transcript unavailable";
        const footer = document.createElement("div");
        footer.className = "voice-transcript-footer";
        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "micro-action-btn";
        retryBtn.textContent = "Retry transcribe";
        retryBtn.addEventListener("click", () => retryTranscribeMessage(msg.id));
        footer.appendChild(retryBtn);
        bubble.appendChild(transcriptEl);
        bubble.appendChild(footer);
      } else if (msg.transcriptStatus === "off") {
        const footer = document.createElement("div");
        footer.className = "voice-transcript-footer";
        const label = document.createElement("span");
        label.className = "inline-status";
        label.textContent = "Voice note";
        const transcribeBtn = document.createElement("button");
        transcribeBtn.type = "button";
        transcribeBtn.className = "micro-action-btn";
        transcribeBtn.textContent = "Transcribe";
        transcribeBtn.addEventListener("click", () => retryTranscribeMessage(msg.id));
        footer.appendChild(label);
        footer.appendChild(transcribeBtn);
        bubble.appendChild(footer);
      }
    } else {
      const p = document.createElement("p");
      p.className = "user-text";
      p.textContent = msg.text || "";
      bubble.appendChild(p);
    }

    wrapper.appendChild(bubble);
    return wrapper;
  }

  // Assistant message
  const wrap = document.createElement("div");
  wrap.className = "assistant-wrap";

  const metaRow = document.createElement("div");
  metaRow.className = "assistant-meta-row";
  const badge = document.createElement("span");
  badge.className = "assistant-badge";
  const modelMeta = GEMINI_MODELS[msg.model || settings.model];
  badge.textContent = modelMeta ? `Vox · ${modelMeta.shortLabel}` : "Vox";
  metaRow.appendChild(badge);
  wrap.appendChild(metaRow);

  if (msg.thoughtSummary) {
    const details = document.createElement("details");
    details.className = "thought-box";
    const summary = document.createElement("summary");
    summary.textContent = "Thinking summary";
    const content = document.createElement("div");
    content.className = "thought-content";
    content.textContent = msg.thoughtSummary;
    details.appendChild(summary);
    details.appendChild(content);
    wrap.appendChild(details);
  }

  const body = document.createElement("div");
  body.className = "markdown-body";
  const html = renderMarkdownToHtml(msg.text || "");
  body.innerHTML = html || (streaming ? "" : "");
  if (streaming) {
    const cursor = document.createElement("span");
    cursor.className = "streaming-cursor";
    cursor.setAttribute("aria-hidden", "true");
    body.appendChild(cursor);
  }
  wrap.appendChild(body);

  // Wire code copy buttons inside markdown
  body.querySelectorAll("[data-copy-code]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const codeEl = btn.closest(".code-block")?.querySelector("code");
      if (!codeEl) return;
      await navigator.clipboard.writeText(codeEl.textContent || "");
      const prev = btn.textContent;
      btn.textContent = "Copied";
      setTimeout(() => {
        btn.textContent = prev;
      }, 1400);
    });
  });

  if (msg.error) {
    const errEl = document.createElement("div");
    errEl.className = "message-error";
    const errSpan = document.createElement("span");
    errSpan.textContent = msg.error;
    errEl.appendChild(errSpan);
    wrap.appendChild(errEl);
  }

  if (!streaming && msg.text) {
    const actions = document.createElement("div");
    actions.className = "message-actions";

    const speakBtn = document.createElement("button");
    speakBtn.type = "button";
    speakBtn.className = "msg-action-btn";
    speakBtn.setAttribute("data-speak-msg", msg.id);
    speakBtn.title = "Listen to response";
    speakBtn.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
        <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>
      </svg>
      <span>Listen</span>
    `;
    if (activeSpeechMsgId === msg.id) speakBtn.classList.add("active");
    speakBtn.addEventListener("click", () => {
      const mode = settings.readAloud === "gemini" ? "gemini" : "browser";
      speakAssistantMessage(msg, speakBtn, mode);
    });

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "msg-action-btn";
    copyBtn.title = "Copy response";
    copyBtn.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>
        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
      </svg>
      <span>Copy</span>
    `;
    copyBtn.addEventListener("click", async () => {
      await navigator.clipboard.writeText(msg.text || "");
      const span = copyBtn.querySelector("span");
      if (span) {
        span.textContent = "Copied";
        setTimeout(() => {
          span.textContent = "Copy";
        }, 1400);
      }
    });

    actions.appendChild(speakBtn);
    actions.appendChild(copyBtn);
    wrap.appendChild(actions);
  }

  wrapper.appendChild(wrap);
  return wrapper;
}

function renderConversation() {
  renderEmptyStateVisibility();
  const conv = getActiveConversation();
  els.messagesList.innerHTML = "";
  if (!conv) return;

  for (const msg of conv.messages) {
    const el = buildMessageElement(msg, { streaming: false });
    els.messagesList.appendChild(el);
  }
  scrollToBottom();
}

function updateRenderedMessage(msg, { streaming = false } = {}) {
  const existing = els.messagesList.querySelector(`[data-msg-id="${msg.id}"]`);
  const fresh = buildMessageElement(msg, { streaming });
  if (existing) {
    existing.replaceWith(fresh);
  } else {
    els.messagesList.appendChild(fresh);
  }
}

// --- Transcription helper ---
async function runTranscriptionForMessage(conv, userMsg, base64Audio, mimeType) {
  try {
    const transcript = await transcribeAudio({
      apiKey: settings.apiKey,
      base64Audio,
      mimeType,
    });
    userMsg.text = transcript || "(No speech detected)";
    userMsg.transcriptStatus = "done";

    // Update conversation title from first spoken words
    if (conv.messages[0]?.id === userMsg.id && transcript) {
      conv.title = deriveTitle(transcript);
    }
  } catch (err) {
    console.warn("[Vox] Transcription failed:", err);
    userMsg.transcriptStatus = "error";
  }
  updateRenderedMessage(userMsg);
  await saveConversations(conversations, activeConversationId);
}

async function retryTranscribeMessage(messageId) {
  const conv = getActiveConversation();
  if (!conv) return;
  const userMsg = conv.messages.find((m) => m.id === messageId);
  if (!userMsg) return;
  if (!settings.apiKey) {
    showBanner("Add your Gemini API key in Settings first.");
    return;
  }

  const blob = await getAudioClip(messageId);
  if (!blob) {
    showBanner("Audio clip is no longer stored locally.");
    return;
  }

  const { blobToBase64 } = await import("./audio-recorder.js");
  const base64Audio = await blobToBase64(blob);
  userMsg.transcriptStatus = "pending";
  updateRenderedMessage(userMsg);

  await runTranscriptionForMessage(
    conv,
    userMsg,
    base64Audio,
    userMsg.audioMimeType || "audio/webm"
  );
}

// --- Core Chat Turn Execution ---
async function sendChatTurn({ kind, text = "", voiceData = null }) {
  hideBanner();

  if (!settings.apiKey || !settings.apiKey.trim()) {
    showBanner("Add your Gemini API key to start chatting.", {
      actionLabel: "Settings",
      onAction: openSettingsDrawer,
    });
    return;
  }

  if (isStreaming) return;

  const conv = ensureActiveConversation();
  const priorMessages = [...conv.messages];
  const previousInteractionId = conv.lastInteractionId;

  const userMsg = {
    id: makeId("usr"),
    role: "user",
    kind,
    text: kind === "text" ? text.trim() : "",
    transcriptStatus:
      kind === "voice"
        ? settings.autoTranscribe
          ? "pending"
          : "off"
        : undefined,
    audioDurationMs: voiceData?.durationMs,
    audioMimeType: voiceData?.mimeType,
    createdAt: Date.now(),
  };

  if (conv.messages.length === 0) {
    conv.title =
      kind === "text" ? deriveTitle(userMsg.text) : "Voice conversation";
  }

  if (kind === "voice" && voiceData?.blob) {
    await saveAudioClip(userMsg.id, voiceData.blob).catch((e) =>
      console.warn("[Vox] Could not store voice clip in IndexedDB:", e)
    );
  }

  const assistantMsg = {
    id: makeId("ast"),
    role: "assistant",
    kind: "text",
    text: "",
    thoughtSummary: "",
    model: settings.model,
    createdAt: Date.now(),
  };

  conv.messages.push(userMsg, assistantMsg);
  conv.updatedAt = Date.now();
  renderEmptyStateVisibility();
  updateRenderedMessage(userMsg);
  updateRenderedMessage(assistantMsg, { streaming: true });
  scrollToBottom();

  // Kick off parallel smart transcription so user sees their spoken prompt cleanly
  let transcribePromise = Promise.resolve();
  if (kind === "voice" && voiceData && settings.autoTranscribe) {
    transcribePromise = runTranscriptionForMessage(
      conv,
      userMsg,
      voiceData.base64,
      voiceData.mimeType
    );
  }

  const inputContent =
    kind === "voice" && voiceData
      ? [
          {
            type: "audio",
            data: voiceData.base64,
            mime_type: voiceData.mimeType,
          },
        ]
      : userMsg.text;

  isStreaming = true;
  activeStreamController = new AbortController();
  updateComposerButtons();
  setHint("Gemini is listening & replying…");

  let renderQueued = false;
  const scheduleStreamPaint = () => {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      updateRenderedMessage(assistantMsg, { streaming: true });
      scrollToBottom();
    });
  };

  try {
    const result = await streamChatInteraction({
      apiKey: settings.apiKey,
      model: settings.model,
      thinkingDepth: settings.thinkingDepth,
      systemInstruction: settings.systemInstruction,
      previousInteractionId,
      inputContent,
      fallbackHistory: priorMessages,
      signal: activeStreamController.signal,
      onCreated: (id) => {
        assistantMsg.interactionId = id;
      },
      onThoughtDelta: (delta) => {
        assistantMsg.thoughtSummary += delta;
        scheduleStreamPaint();
      },
      onTextDelta: (delta) => {
        assistantMsg.text += delta;
        scheduleStreamPaint();
      },
      onCompleted: ({ interactionId, usage }) => {
        if (interactionId) {
          assistantMsg.interactionId = interactionId;
          conv.lastInteractionId = interactionId;
        }
        if (usage) {
          assistantMsg.usage = usage;
        }
      },
    });

    if (result?.interactionId) {
      conv.lastInteractionId = result.interactionId;
    }
  } catch (err) {
    if (err.name === "AbortError") {
      if (!assistantMsg.text) {
        assistantMsg.text = "_(Response stopped)_";
      }
    } else {
      assistantMsg.error = err.message || "Request failed.";
    }
  } finally {
    isStreaming = false;
    activeStreamController = null;
    updateComposerButtons();
    setHint("Tap mic to speak · Alt+R shortcut");
    updateRenderedMessage(assistantMsg, { streaming: false });
    scrollToBottom();

    await transcribePromise;
    conv.updatedAt = Date.now();
    await saveConversations(conversations, activeConversationId);

    if (
      settings.readAloud !== "off" &&
      assistantMsg.text &&
      !assistantMsg.error
    ) {
      const btn = document.querySelector(`[data-speak-msg="${assistantMsg.id}"]`);
      speakAssistantMessage(assistantMsg, btn, settings.readAloud);
    }
  }
}

// --- Recording Flow ---
async function startVoiceRecording() {
  if (recorder.isRecording || isStreaming) return;
  hideBanner();
  stopAnyPlayback();

  if (!settings.apiKey || !settings.apiKey.trim()) {
    showBanner("Add your Gemini API key before recording.", {
      actionLabel: "Settings",
      onAction: openSettingsDrawer,
    });
    return;
  }

  try {
    await recorder.start({
      onLevel: drawWaveform,
      onTick: (ms) => {
        els.recTimer.textContent = formatDuration(ms);
      },
    });

    els.composerIdle.classList.add("hidden");
    els.composerRecording.classList.remove("hidden");
    els.recTimer.textContent = "0:00";
    setHint("Recording… Tap ↑ to send or ✎ to edit text first");
    micPermissionState = "granted";
    refreshMicPermission();
  } catch (err) {
    if (err.code === "PERMISSION_DENIED") {
      micPermissionState = "denied";
      refreshMicPermission();
      showBanner("Microphone permission is needed for this extension.", {
        actionLabel: "Grant Access",
        onAction: openPermissionsTab,
      });
    } else {
      showBanner(err.message || "Could not access microphone.");
    }
  }
}

async function finishRecordingAndSend() {
  if (!recorder.isRecording) return;
  setRecordingUiIdle();
  try {
    const voiceData = await recorder.stop();
    if (voiceData) {
      await sendChatTurn({ kind: "voice", voiceData });
    }
  } catch (err) {
    showBanner(err.message || "Could not capture voice recording.");
  }
}

async function finishRecordingToInput() {
  if (!recorder.isRecording) return;
  setRecordingUiIdle();
  try {
    const voiceData = await recorder.stop();
    if (!voiceData) return;

    setHint("Transcribing to text box…");
    els.textInput.disabled = true;
    const transcript = await transcribeAudio({
      apiKey: settings.apiKey,
      base64Audio: voiceData.base64,
      mimeType: voiceData.mimeType,
    });

    const existing = els.textInput.value.trim();
    els.textInput.value = existing ? `${existing} ${transcript}` : transcript;
    autoResizeTextarea();
    els.textInput.focus();
  } catch (err) {
    showBanner(err.message || "Transcription failed.");
  } finally {
    els.textInput.disabled = false;
    setHint("Tap mic to speak · Alt+R shortcut");
  }
}

function cancelRecording() {
  if (!recorder.isRecording) return;
  recorder.cancel();
  setRecordingUiIdle();
  setHint("Tap mic to speak · Alt+R shortcut");
}

function setRecordingUiIdle() {
  els.composerRecording.classList.add("hidden");
  els.composerIdle.classList.remove("hidden");
  updateComposerButtons();
}

// --- Drawers (Settings & History) ---
function closeAllDrawers() {
  els.settingsDrawer.classList.add("hidden");
  els.historyDrawer.classList.add("hidden");
  els.drawerBackdrop.classList.add("hidden");
}

function openSettingsDrawer() {
  populateSettingsForm();
  refreshMicPermission();
  els.historyDrawer.classList.add("hidden");
  els.settingsDrawer.classList.remove("hidden");
  els.drawerBackdrop.classList.remove("hidden");
}

function openHistoryDrawer() {
  renderHistoryList();
  els.settingsDrawer.classList.add("hidden");
  els.historyDrawer.classList.remove("hidden");
  els.drawerBackdrop.classList.remove("hidden");
}

function setSegmentedActive(container, value) {
  container.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.value === value);
  });
}

function getSegmentedActive(container, fallback) {
  const active = container.querySelector(".seg-btn.active");
  return active ? active.dataset.value : fallback;
}

function populateSettingsForm() {
  els.settingsApiKey.value = settings.apiKey || "";
  els.settingsApiKey.type = "password";
  els.toggleKeyVisBtn.textContent = "Show";
  els.settingsKeyStatus.textContent = "";
  els.settingsKeyStatus.className = "inline-status";

  els.settingsModel.value = settings.model || "gemini-helium";
  setSegmentedActive(els.thinkingSegmented, settings.thinkingDepth || "fast");
  els.settingsAutoTranscribe.checked = Boolean(settings.autoTranscribe);
  els.settingsReadAloud.value = settings.readAloud || "off";
  els.settingsTtsVoice.value = settings.ttsVoice || "Kore";
  els.ttsVoiceGroup.classList.toggle("hidden", els.settingsReadAloud.value !== "gemini");
  setSegmentedActive(els.themeSegmented, settings.theme || "system");
  els.settingsSystemInstruction.value =
    settings.systemInstruction || DEFAULT_SYSTEM_INSTRUCTION;
}

function renderHistoryList() {
  const list = els.historyList;
  list.innerHTML = "";
  const nonEmpty = conversations.filter((c) => (c.messages || []).length > 0);

  if (nonEmpty.length === 0) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = "No conversations yet. Tap the mic to start talking.";
    list.appendChild(empty);
    return;
  }

  for (const conv of nonEmpty) {
    const item = document.createElement("div");
    item.className = "history-item";
    if (conv.id === activeConversationId) {
      item.classList.add("active");
    }

    const main = document.createElement("div");
    main.className = "history-item-main";
    const title = document.createElement("div");
    title.className = "history-item-title";
    title.textContent = conv.title || "Conversation";
    const meta = document.createElement("div");
    meta.className = "history-item-meta";
    const count = conv.messages.length;
    meta.textContent = `${count} message${count === 1 ? "" : "s"} · ${formatRelativeTime(conv.updatedAt)}`;
    main.appendChild(title);
    main.appendChild(meta);

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "history-del-btn";
    delBtn.title = "Delete conversation";
    delBtn.setAttribute("aria-label", "Delete conversation");
    delBtn.innerHTML = "&times;";
    delBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      await deleteConversationById(conv.id);
    });

    item.appendChild(main);
    item.appendChild(delBtn);

    item.addEventListener("click", async () => {
      if (isStreaming || recorder.isRecording) return;
      stopAnyPlayback();
      activeConversationId = conv.id;
      await setActiveConversationId(conv.id);
      renderConversation();
      closeAllDrawers();
    });

    list.appendChild(item);
  }
}

function revokeClipUrls(messageIds) {
  for (const id of messageIds || []) {
    const url = clipUrlCache.get(id);
    if (url) {
      URL.revokeObjectURL(url);
      clipUrlCache.delete(id);
    }
  }
}

async function deleteConversationById(id) {
  const target = conversations.find((c) => c.id === id);
  if (target) {
    const msgIds = (target.messages || []).map((m) => m.id);
    revokeClipUrls(msgIds);
    deleteAudioClips(msgIds).catch(() => {});
  }
  conversations = conversations.filter((c) => c.id !== id);
  if (activeConversationId === id) {
    const next = conversations[0] || createConversation(settings.model);
    if (!conversations.includes(next)) conversations.unshift(next);
    activeConversationId = next.id;
  }
  await saveConversations(conversations, activeConversationId);
  renderHistoryList();
  renderConversation();
}

async function startNewConversation() {
  if (recorder.isRecording) cancelRecording();
  if (isStreaming && activeStreamController) {
    activeStreamController.abort();
  }
  stopAnyPlayback();
  hideBanner();

  const existing = getActiveConversation();
  if (existing && existing.messages.length === 0) {
    els.textInput.focus();
    return;
  }

  const fresh = createConversation(settings.model);
  conversations.unshift(fresh);
  activeConversationId = fresh.id;
  await saveConversations(conversations, activeConversationId);
  renderConversation();
}

// --- Event Listeners ---
function wireEvents() {
  els.quickModelSelect.addEventListener("change", async () => {
    settings = await saveSettings({ model: els.quickModelSelect.value });
  });

  els.newChatBtn.addEventListener("click", startNewConversation);
  els.settingsBtn.addEventListener("click", openSettingsDrawer);
  els.historyBtn.addEventListener("click", openHistoryDrawer);
  els.closeSettingsBtn.addEventListener("click", closeAllDrawers);
  els.closeHistoryBtn.addEventListener("click", closeAllDrawers);
  els.drawerBackdrop.addEventListener("click", closeAllDrawers);

  els.composerErrorClose.addEventListener("click", hideBanner);
  els.openMicSetupBtn.addEventListener("click", openPermissionsTab);
  els.settingsMicBtn.addEventListener("click", openPermissionsTab);

  // Inline API Key onboarding
  els.inlineApiKey.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      els.inlineSaveKeyBtn.click();
    }
  });

  els.inlineSaveKeyBtn.addEventListener("click", async () => {
    const key = els.inlineApiKey.value.trim();
    if (!key) {
      els.inlineKeyStatus.textContent = "Paste a valid key";
      els.inlineKeyStatus.className = "inline-status err";
      return;
    }
    els.inlineSaveKeyBtn.disabled = true;
    els.inlineKeyStatus.textContent = "Verifying…";
    els.inlineKeyStatus.className = "inline-status";

    try {
      await verifyApiKey(key);
      settings = await saveSettings({ apiKey: key });
      els.inlineKeyStatus.textContent = "Connected!";
      els.inlineKeyStatus.className = "inline-status ok";
      renderEmptyStateVisibility();
    } catch (err) {
      els.inlineKeyStatus.textContent = err.message || "Invalid key";
      els.inlineKeyStatus.className = "inline-status err";
    } finally {
      els.inlineSaveKeyBtn.disabled = false;
    }
  });

  // Starter prompts & CTA
  els.heroRecordBtn.addEventListener("click", startVoiceRecording);
  document.querySelectorAll(".chip-btn").forEach((chip) => {
    chip.addEventListener("click", () => {
      const prompt = chip.dataset.prompt;
      if (prompt) sendChatTurn({ kind: "text", text: prompt });
    });
  });

  // Text composer
  els.textInput.addEventListener("input", autoResizeTextarea);
  els.textInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const val = els.textInput.value.trim();
      if (val && !isStreaming) {
        els.textInput.value = "";
        autoResizeTextarea();
        sendChatTurn({ kind: "text", text: val });
      }
    }
  });

  els.sendBtn.addEventListener("click", () => {
    const val = els.textInput.value.trim();
    if (val && !isStreaming) {
      els.textInput.value = "";
      autoResizeTextarea();
      sendChatTurn({ kind: "text", text: val });
    }
  });

  els.stopStreamBtn.addEventListener("click", () => {
    if (activeStreamController) activeStreamController.abort();
  });

  // Voice recording controls
  els.recordBtn.addEventListener("click", startVoiceRecording);
  els.recCancelBtn.addEventListener("click", cancelRecording);
  els.recDictateBtn.addEventListener("click", finishRecordingToInput);
  els.recSendBtn.addEventListener("click", finishRecordingAndSend);

  // Keyboard shortcuts inside side panel
  document.addEventListener("keydown", (e) => {
    if (e.altKey && (e.key === "r" || e.key === "R")) {
      e.preventDefault();
      if (recorder.isRecording) {
        finishRecordingAndSend();
      } else {
        startVoiceRecording();
      }
    } else if (e.key === "Escape") {
      if (recorder.isRecording) {
        cancelRecording();
      } else if (
        !els.settingsDrawer.classList.contains("hidden") ||
        !els.historyDrawer.classList.contains("hidden")
      ) {
        closeAllDrawers();
      }
    }
  });

  // Settings Drawer controls
  els.toggleKeyVisBtn.addEventListener("click", () => {
    const isHidden = els.settingsApiKey.type === "password";
    els.settingsApiKey.type = isHidden ? "text" : "password";
    els.toggleKeyVisBtn.textContent = isHidden ? "Hide" : "Show";
  });

  els.testKeyBtn.addEventListener("click", async () => {
    const key = els.settingsApiKey.value.trim();
    els.testKeyBtn.disabled = true;
    els.settingsKeyStatus.textContent = "Testing…";
    els.settingsKeyStatus.className = "inline-status";
    try {
      await verifyApiKey(key);
      els.settingsKeyStatus.textContent = "Key verified";
      els.settingsKeyStatus.className = "inline-status ok";
    } catch (err) {
      els.settingsKeyStatus.textContent = err.message || "Failed";
      els.settingsKeyStatus.className = "inline-status err";
    } finally {
      els.testKeyBtn.disabled = false;
    }
  });

  els.thinkingSegmented.addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (btn) setSegmentedActive(els.thinkingSegmented, btn.dataset.value);
  });

  els.themeSegmented.addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (btn) {
      setSegmentedActive(els.themeSegmented, btn.dataset.value);
      applyTheme(btn.dataset.value);
    }
  });

  els.settingsReadAloud.addEventListener("change", () => {
    els.ttsVoiceGroup.classList.toggle(
      "hidden",
      els.settingsReadAloud.value !== "gemini"
    );
  });

  els.resetSystemBtn.addEventListener("click", () => {
    els.settingsSystemInstruction.value = DEFAULT_SYSTEM_INSTRUCTION;
  });

  els.saveSettingsBtn.addEventListener("click", async () => {
    settings = await saveSettings({
      apiKey: els.settingsApiKey.value.trim(),
      model: els.settingsModel.value,
      thinkingDepth: getSegmentedActive(els.thinkingSegmented, "fast"),
      autoTranscribe: els.settingsAutoTranscribe.checked,
      readAloud: els.settingsReadAloud.value,
      ttsVoice: els.settingsTtsVoice.value,
      theme: getSegmentedActive(els.themeSegmented, "system"),
      systemInstruction:
        els.settingsSystemInstruction.value.trim() || DEFAULT_SYSTEM_INSTRUCTION,
    });
    els.quickModelSelect.value = settings.model;
    applyTheme(settings.theme);
    renderEmptyStateVisibility();
    closeAllDrawers();
  });

  els.clearHistoryBtn.addEventListener("click", async () => {
    stopAnyPlayback();
    const allMsgIds = conversations.flatMap((c) => (c.messages || []).map((m) => m.id));
    revokeClipUrls(allMsgIds);
    deleteAudioClips(allMsgIds).catch(() => {});
    const fresh = createConversation(settings.model);
    conversations = [fresh];
    activeConversationId = fresh.id;
    await saveConversations(conversations, activeConversationId);
    renderHistoryList();
    renderConversation();
    closeAllDrawers();
  });

  // Listen for microphone grant from permissions.html tab
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "VOX_MIC_GRANTED") {
      micPermissionState = "granted";
      refreshMicPermission();
      hideBanner();
    }
  });
}

// --- Boot ---
async function init() {
  settings = await loadSettings();
  applyTheme(settings.theme);
  els.quickModelSelect.value = settings.model || "gemini-helium";

  const loaded = await loadConversations();
  conversations = loaded.conversations;
  activeConversationId = loaded.activeConversationId;

  if (conversations.length === 0) {
    const fresh = createConversation(settings.model);
    conversations = [fresh];
    activeConversationId = fresh.id;
  } else if (!conversations.some((c) => c.id === activeConversationId)) {
    activeConversationId = conversations[0].id;
  }

  wireEvents();
  await refreshMicPermission();
  renderConversation();
  updateComposerButtons();
}

init().catch((err) => {
  console.error("[Vox] Initialization failed:", err);
});
