import {
  DEFAULT_JOB_SOURCES,
  DEFAULT_SETTINGS,
  DEFAULT_SYSTEM_INSTRUCTION,
  DEFAULT_VISA_SEARCH_PREFS,
  MAX_JOB_AGE_DAYS,
  clampMaxAgeDays,
  clearVisaJobs,
  createConversation,
  deleteAudioClips,
  deleteVisaJob,
  getAudioClip,
  loadConversations,
  loadSettings,
  loadVisaJobsState,
  pruneExpiredJobs,
  saveAudioClip,
  saveConversations,
  saveCustomJobSources,
  saveSettings,
  saveVisaSearchPrefs,
  setActiveConversationId,
  updateVisaJobStatus,
} from "./storage.js";
import {
  VoiceRecorder,
  checkMicrophonePermission,
  formatDuration,
  prepareAudioBlobForApi,
} from "./audio-recorder.js";
import {
  GEMINI_MODELS,
  streamChatInteraction,
  synthesizeSpeech,
  transcribeAudio,
  verifyApiKey,
} from "./gemini-client.js";
import { renderMarkdownToHtml, stripMarkdownForSpeech } from "./markdown.js";
import {
  inspectActiveChromeTab,
  runAutonomousJobInspection,
} from "./job-inspector.js";
import {
  canonicalizeJobUrl,
  formatAgeDaysLabel,
  normalizeCustomSourceInput,
  parseJobDate,
} from "./job-verifier.js";

// --- State ---
let settings = { ...DEFAULT_SETTINGS };
let conversations = [];
let activeConversationId = null;
let micPermissionState = "unknown";
let isStreaming = false;
let activeStreamController = null;
let activeAudioPlayback = null; // { audioEl, btnEl, progressEl, url, messageId }
let activeSpeechMsgId = null;

let activeWorkspace = "chat"; // "chat" | "jobs"
let visaJobs = [];
let visaSearchPrefs = { ...DEFAULT_VISA_SEARCH_PREFS };
let customJobSources = [];
let lastScanMeta = null;
let isScanningJobs = false;
let activeJobScanController = null;
let sourceProgressMap = new Map();
let scanLogs = [];
let savedOnlyFilter = false;

const recorder = new VoiceRecorder();
const clipUrlCache = new Map(); // messageId -> objectURL

// --- DOM References ---
const els = {
  quickModelSelect: document.getElementById("quick-model-select"),
  historyBtn: document.getElementById("history-btn"),
  newChatBtn: document.getElementById("new-chat-btn"),
  settingsBtn: document.getElementById("settings-btn"),

  tabChatBtn: document.getElementById("tab-chat-btn"),
  tabJobsBtn: document.getElementById("tab-jobs-btn"),
  jobsTabBadge: document.getElementById("jobs-tab-badge"),

  chatScroll: document.getElementById("chat-scroll"),
  composerDock: document.querySelector(".composer-dock"),
  emptyState: document.getElementById("empty-state"),
  apiSetupCard: document.getElementById("api-setup-card"),
  inlineApiKey: document.getElementById("inline-api-key"),
  inlineSaveKeyBtn: document.getElementById("inline-save-key-btn"),
  inlineKeyStatus: document.getElementById("inline-key-status"),
  openJobsWorkspaceBtn: document.getElementById("open-jobs-workspace-btn"),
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

  jobsView: document.getElementById("jobs-view"),
  jobsWindowNote: document.getElementById("jobs-window-note"),
  jobRoleInput: document.getElementById("job-role-input"),
  jobCountrySelect: document.getElementById("job-country-select"),
  jobAgeSelect: document.getElementById("job-age-select"),
  jobRemoteCheck: document.getElementById("job-remote-check"),
  toggleSourcesBtn: document.getElementById("toggle-sources-btn"),
  sourcesToggleLabel: document.getElementById("sources-toggle-label"),
  sourcesPanel: document.getElementById("sources-panel"),
  defaultSourcesList: document.getElementById("default-sources-list"),
  customSourceInput: document.getElementById("custom-source-input"),
  addCustomSourceBtn: document.getElementById("add-custom-source-btn"),
  customSourcesList: document.getElementById("custom-sources-list"),
  startJobScanBtn: document.getElementById("start-job-scan-btn"),
  stopJobScanBtn: document.getElementById("stop-job-scan-btn"),
  scanTabBtn: document.getElementById("scan-tab-btn"),
  scanStatusCard: document.getElementById("scan-status-card"),
  scanPulse: document.getElementById("scan-pulse"),
  scanStatusText: document.getElementById("scan-status-text"),
  scanStatsText: document.getElementById("scan-stats-text"),
  sourceProgressGrid: document.getElementById("source-progress-grid"),
  scanLogDetails: document.getElementById("scan-log-details"),
  scanLogList: document.getElementById("scan-log-list"),
  listFilterInput: document.getElementById("list-filter-input"),
  listSavedOnlyBtn: document.getElementById("list-saved-only-btn"),
  listSourceFilter: document.getElementById("list-source-filter"),
  jobsCountLabel: document.getElementById("jobs-count-label"),
  sendJobsToChatBtn: document.getElementById("send-jobs-to-chat-btn"),
  exportJobsBtn: document.getElementById("export-jobs-btn"),
  clearJobsBtn: document.getElementById("clear-jobs-btn"),
  jobsEmptyState: document.getElementById("jobs-empty-state"),
  jobsCardsList: document.getElementById("jobs-cards-list"),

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
  settingsJobTools: document.getElementById("settings-job-tools"),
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
        transcriptEl.textContent = msg.transcriptError
          ? `Transcript unavailable (${msg.transcriptError})`
          : "Transcript unavailable";
        if (msg.transcriptError) {
          transcriptEl.title = msg.transcriptError;
        }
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

  if (msg.toolStatus) {
    const toolBox = document.createElement("div");
    toolBox.className = `tool-status-box${msg.toolStatusRunning ? " running" : ""}`;
    const pulse = document.createElement("span");
    pulse.className = "scan-pulse";
    pulse.setAttribute("aria-hidden", "true");
    if (!msg.toolStatusRunning) pulse.classList.add("hidden");
    const textSpan = document.createElement("span");
    textSpan.textContent = msg.toolStatus;
    toolBox.appendChild(pulse);
    toolBox.appendChild(textSpan);
    wrap.appendChild(toolBox);
  }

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

    if (msg.hasJobResults) {
      const openJobsBtn = document.createElement("button");
      openJobsBtn.type = "button";
      openJobsBtn.className = "msg-action-btn open-jobs-inline-btn";
      openJobsBtn.textContent = `Open Visa IT Jobs (${visaJobs.length})`;
      openJobsBtn.addEventListener("click", () => switchWorkspace("jobs"));
      actions.appendChild(openJobsBtn);
    }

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
    delete userMsg.transcriptError;

    // Update conversation title from first spoken words
    if (conv.messages[0]?.id === userMsg.id && transcript) {
      conv.title = deriveTitle(transcript);
    }
  } catch (err) {
    console.warn("[Vox] Transcription failed:", err);
    userMsg.transcriptStatus = "error";
    userMsg.transcriptError = err?.message || "Transcription failed.";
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

  userMsg.transcriptStatus = "pending";
  delete userMsg.transcriptError;
  updateRenderedMessage(userMsg);

  let prepared;
  try {
    prepared = await prepareAudioBlobForApi(blob, userMsg.audioMimeType || "audio/wav");
  } catch (err) {
    userMsg.transcriptStatus = "error";
    userMsg.transcriptError = err?.message || "Audio clip is empty or corrupted.";
    updateRenderedMessage(userMsg);
    await saveConversations(conversations, activeConversationId);
    showBanner(userMsg.transcriptError);
    return;
  }

  if (prepared.transcoded && prepared.blob) {
    userMsg.audioMimeType = prepared.mimeType;
    revokeClipUrls([userMsg.id]);
    await saveAudioClip(userMsg.id, prepared.blob).catch(() => {});
  }

  await runTranscriptionForMessage(
    conv,
    userMsg,
    prepared.base64,
    prepared.mimeType
  );
}

// --- Gemini Chat Tool Declarations for Autonomous Visa IT Job Search ---
const CHAT_JOB_TOOLS = [
  {
    type: "function",
    name: "inspect_visa_it_jobs",
    description:
      "Autonomously inspect multiple job platforms, websites, company ATS boards (Greenhouse, Lever, Ashby), and social media accounts (X/Twitter, Reddit, Hacker News, LinkedIn) for IT jobs that explicitly offer visa sponsorship and were posted within the last 15 days. Saves verified jobs into the extension's persistent Visa IT Jobs list and returns them.",
    parameters: {
      type: "object",
      properties: {
        roleQuery: {
          type: "string",
          description: "Optional IT role or tech stack filter (e.g. 'Backend', 'DevOps', 'AI'). Leave empty for all IT roles.",
        },
        country: {
          type: "string",
          description: "Optional target country or region (e.g. 'UK', 'Germany', 'EU', 'Netherlands', 'USA', 'Canada', 'Australia', 'UAE'). Leave empty for global.",
        },
        remoteOnly: {
          type: "boolean",
          description: "Set true if the user explicitly requested remote jobs only.",
        },
        maxAgeDays: {
          type: "integer",
          description: "Maximum age in days (strictly 1 to 15, default 15).",
        },
        customUrl: {
          type: "string",
          description: "Optional specific website URL or @social handle the user asked to inspect.",
        },
      },
    },
  },
  {
    type: "function",
    name: "get_saved_visa_jobs",
    description:
      "Retrieve the currently accumulated list of verified IT visa-sponsorship jobs (strictly posted within the last 15 days) already saved in the extension.",
    parameters: {
      type: "object",
      properties: {
        roleFilter: {
          type: "string",
          description: "Optional keyword to filter saved jobs.",
        },
        countryFilter: {
          type: "string",
          description: "Optional country/location filter.",
        },
        limit: {
          type: "integer",
          description: "Maximum number of jobs to return (default 25).",
        },
      },
    },
  },
];

function createChatToolExecutors(assistantMsg, scheduleStreamPaint, signal) {
  return {
    inspect_visa_it_jobs: async (args, reportProgress) => {
      if (isScanningJobs) {
        return {
          status: "busy",
          message: "A multi-platform inspection scan is already running in the Visa IT Jobs tab.",
          existingCount: visaJobs.length,
        };
      }

      const maxDays = clampMaxAgeDays(args.maxAgeDays ?? visaSearchPrefs.maxAgeDays ?? MAX_JOB_AGE_DAYS);
      const effectivePrefs = {
        ...visaSearchPrefs,
        roleQuery: typeof args.roleQuery === "string" ? args.roleQuery : visaSearchPrefs.roleQuery,
        country: typeof args.country === "string" ? args.country : visaSearchPrefs.country,
        remoteOnly: typeof args.remoteOnly === "boolean" ? args.remoteOnly : visaSearchPrefs.remoteOnly,
        maxAgeDays: maxDays,
      };

      const tempCustomSources = [...customJobSources];
      if (args.customUrl) {
        const normalized = normalizeCustomSourceInput(args.customUrl);
        if (normalized && !tempCustomSources.some((s) => s.url === normalized.url)) {
          tempCustomSources.unshift(normalized);
        }
      }

      isScanningJobs = true;
      activeJobScanController = new AbortController();
      const abortOnParent = () => activeJobScanController?.abort();
      signal?.addEventListener("abort", abortOnParent, { once: true });

      sourceProgressMap = new Map();
      scanLogs = [];
      updateScanButtonsUi();

      try {
        const result = await runAutonomousJobInspection({
          apiKey: settings.apiKey,
          model: settings.model,
          thinkingDepth: settings.thinkingDepth === "deep" ? "deep" : "balanced",
          filters: effectivePrefs,
          customSources: tempCustomSources,
          signal: activeJobScanController.signal,
          onSourceProgress: (prog) => {
            sourceProgressMap.set(prog.sourceId, prog);
            if (prog.status === "running") {
              const msg = `Inspecting ${prog.sourceName}… (${visaJobs.length} in list)`;
              assistantMsg.toolStatus = msg;
              assistantMsg.toolStatusRunning = true;
              reportProgress?.(msg);
              scheduleStreamPaint();
            }
            renderScanStatus();
          },
          onLog: (entry) => {
            appendScanLog(entry);
          },
          onJobsUpdated: ({ jobs, newlyAdded, sourceName }) => {
            visaJobs = jobs;
            renderJobsBadge();
            renderJobsList();
            assistantMsg.hasJobResults = true;
            const msg = `Added ${newlyAdded.length} verified job(s) from ${sourceName} · Total list: ${jobs.length}`;
            assistantMsg.toolStatus = msg;
            scheduleStreamPaint();
          },
        });

        lastScanMeta = result.scanMeta;
        assistantMsg.hasJobResults = true;
        assistantMsg.toolStatusRunning = false;
        assistantMsg.toolStatus = `Inspection complete: ${result.discoveredJobs.length} verified (<= ${maxDays}d) · Total saved list: ${visaJobs.length}`;
        renderScanStatus();
        renderJobsBadge();
        renderJobsList();
        scheduleStreamPaint();

        const topJobs = (result.discoveredJobs.length > 0 ? result.discoveredJobs : visaJobs)
          .slice(0, 25)
          .map((j) => ({
            title: j.title,
            company: j.company,
            location: j.location,
            remoteType: j.remoteType,
            itCategory: j.itCategory,
            visaTypes: j.visaTypes,
            visaEvidence: j.visaEvidence,
            postedDate: j.postedDateDisplay,
            sourceName: j.sourceName,
            applyUrl: j.applyUrl,
          }));

        return {
          cutoffDate: result.scanMeta.cutoffIso,
          todayDate: result.scanMeta.todayIso,
          maxAgeDays: maxDays,
          totalScanned: result.scanMeta.totalScanned,
          newlyVerifiedThisRun: result.discoveredJobs.length,
          totalSavedInList: visaJobs.length,
          jobs: topJobs,
        };
      } finally {
        signal?.removeEventListener("abort", abortOnParent);
        isScanningJobs = false;
        activeJobScanController = null;
        assistantMsg.toolStatusRunning = false;
        updateScanButtonsUi();
      }
    },

    get_saved_visa_jobs: async (args) => {
      const { active } = pruneExpiredJobs(visaJobs, Date.now(), MAX_JOB_AGE_DAYS);
      visaJobs = active;
      renderJobsBadge();

      const roleFilter = String(args.roleFilter || "").toLowerCase().trim();
      const countryFilter = String(args.countryFilter || "").toLowerCase().trim();
      const limit = Math.min(40, Math.max(1, Number(args.limit) || 25));

      const filtered = visaJobs.filter((j) => {
        if (roleFilter) {
          const text = `${j.title} ${j.itCategory} ${(j.tags || []).join(" ")} ${j.summary}`.toLowerCase();
          if (!text.includes(roleFilter)) return false;
        }
        if (countryFilter) {
          const loc = `${j.country} ${j.location}`.toLowerCase();
          if (!loc.includes(countryFilter)) return false;
        }
        return true;
      });

      return {
        totalActiveWithin15Days: visaJobs.length,
        matchedCount: filtered.length,
        jobs: filtered.slice(0, limit).map((j) => ({
          title: j.title,
          company: j.company,
          location: j.location,
          itCategory: j.itCategory,
          visaTypes: j.visaTypes,
          visaEvidence: j.visaEvidence,
          postedDate: j.postedDateDisplay,
          sourceName: j.sourceName,
          applyUrl: j.applyUrl,
        })),
      };
    },
  };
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
    toolStatus: "",
    toolStatusRunning: false,
    hasJobResults: false,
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

  const useJobTools = settings.enableJobTools !== false;
  const toolExecutors = useJobTools
    ? createChatToolExecutors(
        assistantMsg,
        scheduleStreamPaint,
        activeStreamController.signal
      )
    : null;

  try {
    const result = await streamChatInteraction({
      apiKey: settings.apiKey,
      model: settings.model,
      thinkingDepth: settings.thinkingDepth,
      systemInstruction: settings.systemInstruction,
      previousInteractionId,
      inputContent,
      fallbackHistory: priorMessages,
      tools: useJobTools ? CHAT_JOB_TOOLS : null,
      toolExecutors,
      signal: activeStreamController.signal,
      onCreated: (id) => {
        assistantMsg.interactionId = id;
      },
      onThoughtDelta: (delta) => {
        assistantMsg.thoughtSummary += delta;
        scheduleStreamPaint();
      },
      onToolStatus: (evt) => {
        if (evt.phase === "start") {
          setHint("Inspecting job sites, portals & social accounts…");
          assistantMsg.toolStatus =
            evt.name === "inspect_visa_it_jobs"
              ? "Inspecting job boards, ATS portals & social media…"
              : "Checking saved Visa IT Jobs list…";
          assistantMsg.toolStatusRunning = true;
          scheduleStreamPaint();
        } else if (evt.phase === "done" || evt.phase === "error") {
          assistantMsg.toolStatusRunning = false;
          setHint("Gemini is summarizing results…");
          scheduleStreamPaint();
        }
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
    assistantMsg.toolStatusRunning = false;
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
  els.settingsJobTools.checked = settings.enableJobTools !== false;
  els.settingsReadAloud.value = settings.readAloud || "off";
  els.settingsTtsVoice.value = settings.ttsVoice || "Kore";
  els.ttsVoiceGroup.classList.toggle("hidden", els.settingsReadAloud.value !== "gemini");
  setSegmentedActive(els.themeSegmented, settings.theme || "system");
  els.settingsSystemInstruction.value =
    settings.systemInstruction || DEFAULT_SYSTEM_INSTRUCTION;
}

// --- Visa Sponsorship IT Jobs Workspace ---

function switchWorkspace(mode) {
  activeWorkspace = mode === "jobs" ? "jobs" : "chat";
  const isJobs = activeWorkspace === "jobs";

  els.tabChatBtn.classList.toggle("active", !isJobs);
  els.tabChatBtn.setAttribute("aria-selected", String(!isJobs));
  els.tabJobsBtn.classList.toggle("active", isJobs);
  els.tabJobsBtn.setAttribute("aria-selected", String(isJobs));

  els.chatScroll.classList.toggle("hidden", isJobs);
  els.composerDock.classList.toggle("hidden", isJobs);
  els.jobsView.classList.toggle("hidden", !isJobs);

  if (isJobs) {
    const { active } = pruneExpiredJobs(visaJobs, Date.now(), MAX_JOB_AGE_DAYS);
    visaJobs = active;
    renderWindowNote();
    renderJobsBadge();
    renderJobsList();
  }
}

function renderJobsBadge() {
  const count = visaJobs.length;
  els.jobsTabBadge.textContent = String(count);
  els.jobsTabBadge.classList.toggle("hidden", count === 0);
}

function renderWindowNote() {
  const days = clampMaxAgeDays(visaSearchPrefs.maxAgeDays ?? MAX_JOB_AGE_DAYS);
  const now = Date.now();
  const cutoff = new Date(now - days * 24 * 60 * 60 * 1000);
  const fmt = (d) =>
    d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  els.jobsWindowNote.textContent = `Window: ${fmt(cutoff)} – ${fmt(new Date(now))} (≤ ${days}d)`;
}

function updateSourcesToggleLabel() {
  const defaultCount = (visaSearchPrefs.enabledSourceIds || []).length;
  const customCount = customJobSources.filter((s) => s.enabled).length;
  els.sourcesToggleLabel.textContent = `Sources (${defaultCount + customCount} active)`;
}

function renderSourcesPanel() {
  const enabledSet = new Set(visaSearchPrefs.enabledSourceIds || []);
  const groups = new Map();
  for (const src of DEFAULT_JOB_SOURCES) {
    if (!groups.has(src.categoryLabel)) {
      groups.set(src.categoryLabel, []);
    }
    groups.get(src.categoryLabel).push(src);
  }

  els.defaultSourcesList.innerHTML = "";
  for (const [label, items] of groups.entries()) {
    const groupEl = document.createElement("div");
    const titleEl = document.createElement("div");
    titleEl.className = "source-group-title";
    titleEl.textContent = label;
    groupEl.appendChild(titleEl);

    const grid = document.createElement("div");
    grid.className = "source-chips-grid";

    for (const src of items) {
      const chip = document.createElement("label");
      chip.className = "source-check-chip";
      chip.title = src.description;

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = enabledSet.has(src.id);
      cb.addEventListener("change", async () => {
        const nextSet = new Set(visaSearchPrefs.enabledSourceIds || []);
        if (cb.checked) nextSet.add(src.id);
        else nextSet.delete(src.id);
        visaSearchPrefs = await saveVisaSearchPrefs({
          enabledSourceIds: Array.from(nextSet),
        });
        updateSourcesToggleLabel();
      });

      const span = document.createElement("span");
      span.textContent = src.name;
      chip.appendChild(cb);
      chip.appendChild(span);
      grid.appendChild(chip);
    }

    groupEl.appendChild(grid);
    els.defaultSourcesList.appendChild(groupEl);
  }

  // Custom websites & social accounts
  els.customSourcesList.innerHTML = "";
  for (const src of customJobSources) {
    const row = document.createElement("div");
    row.className = "custom-source-item";

    const main = document.createElement("label");
    main.className = "custom-source-main";
    main.title = src.url;

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = Boolean(src.enabled);
    cb.addEventListener("change", async () => {
      customJobSources = customJobSources.map((s) =>
        s.id === src.id ? { ...s, enabled: cb.checked } : s
      );
      await saveCustomJobSources(customJobSources);
      updateSourcesToggleLabel();
    });

    const nameSpan = document.createElement("span");
    nameSpan.className = "custom-source-name";
    nameSpan.textContent = src.name;

    const kindBadge = document.createElement("span");
    kindBadge.className = "custom-source-kind";
    kindBadge.textContent = src.kind || "web";

    main.appendChild(cb);
    main.appendChild(nameSpan);
    main.appendChild(kindBadge);

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "history-del-btn";
    delBtn.title = "Remove custom source";
    delBtn.innerHTML = "&times;";
    delBtn.addEventListener("click", async () => {
      customJobSources = customJobSources.filter((s) => s.id !== src.id);
      await saveCustomJobSources(customJobSources);
      renderSourcesPanel();
      updateSourcesToggleLabel();
    });

    row.appendChild(main);
    row.appendChild(delBtn);
    els.customSourcesList.appendChild(row);
  }

  updateSourcesToggleLabel();
}

function appendScanLog(entry) {
  scanLogs.push({
    source: entry?.source || "Inspector",
    level: entry?.level || "info",
    message: entry?.message || "",
    ts: Date.now(),
  });
  if (scanLogs.length > 80) {
    scanLogs = scanLogs.slice(-80);
  }
  renderScanStatus();
}

function renderScanStatus(customHeadline = null) {
  const hasContent =
    isScanningJobs || sourceProgressMap.size > 0 || scanLogs.length > 0 || Boolean(customHeadline);
  els.scanStatusCard.classList.toggle("hidden", !hasContent);
  if (!hasContent) return;

  els.scanPulse.classList.toggle("hidden", !isScanningJobs);

  if (customHeadline) {
    els.scanStatusText.textContent = customHeadline;
  } else if (isScanningJobs) {
    const runningNames = Array.from(sourceProgressMap.values())
      .filter((s) => s.status === "running")
      .map((s) => s.sourceName);
    els.scanStatusText.textContent = runningNames.length
      ? `Inspecting: ${runningNames.slice(0, 2).join(", ")}…`
      : "Inspecting platforms & verifying listings…";
  } else if (lastScanMeta) {
    els.scanStatusText.textContent = `Last scan: ${lastScanMeta.totalNewlyAdded} new · ${visaJobs.length} active (≤${lastScanMeta.maxAgeDays}d)`;
  }

  if (lastScanMeta && !isScanningJobs) {
    els.scanStatsText.textContent = `Scanned ${lastScanMeta.totalScanned} · Verified ${lastScanMeta.totalMatched}`;
  } else {
    const matched = Array.from(sourceProgressMap.values()).reduce(
      (sum, s) => sum + (s.matchedCount || 0),
      0
    );
    els.scanStatsText.textContent = matched ? `${matched} matched this run` : "";
  }

  els.sourceProgressGrid.innerHTML = "";
  for (const prog of sourceProgressMap.values()) {
    const pill = document.createElement("span");
    pill.className = `source-prog-pill ${prog.status || ""}`;
    const icon =
      prog.status === "running"
        ? "⟳"
        : prog.status === "done"
        ? "✓"
        : prog.status === "warn" || prog.status === "error"
        ? "!"
        : "•";
    const countPart =
      prog.status === "done" && typeof prog.matchedCount === "number"
        ? ` ${prog.matchedCount}`
        : "";
    pill.textContent = `${icon} ${prog.sourceName}${countPart}`;
    if (prog.error) pill.title = prog.error;
    els.sourceProgressGrid.appendChild(pill);
  }

  els.scanLogList.innerHTML = "";
  for (const log of scanLogs.slice(-30)) {
    const div = document.createElement("div");
    div.className = `scan-log-entry ${log.level || "info"}`;
    div.textContent = `[${log.source}] ${log.message}`;
    els.scanLogList.appendChild(div);
  }
  els.scanLogList.scrollTop = els.scanLogList.scrollHeight;
}

function updateScanButtonsUi() {
  els.startJobScanBtn.disabled = isScanningJobs;
  els.startJobScanBtn.textContent = isScanningJobs
    ? "Inspecting…"
    : "Inspect Platforms & Search";
  els.stopJobScanBtn.classList.toggle("hidden", !isScanningJobs);
  els.scanTabBtn.disabled = isScanningJobs;
}

function getFilteredVisaJobs() {
  const query = (els.listFilterInput.value || "").trim().toLowerCase();
  const sourceFilter = els.listSourceFilter.value || "all";
  const maxAgeDays = clampMaxAgeDays(visaSearchPrefs.maxAgeDays ?? MAX_JOB_AGE_DAYS);
  const nowMs = Date.now();

  return visaJobs.filter((job) => {
    if (!parseJobDate(job.postedAt, nowMs, maxAgeDays)) return false;
    if (savedOnlyFilter && !job.bookmarked) return false;
    if (sourceFilter !== "all" && job.sourceCategory !== sourceFilter) return false;

    if (query) {
      const hay = [
        job.title,
        job.company,
        job.location,
        job.country,
        job.itCategory,
        job.visaEvidence,
        job.sourceName,
        job.summary,
        ...(job.visaTypes || []),
        ...(job.tags || []),
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
}

function renderJobsList() {
  const nowMs = Date.now();
  const { active } = pruneExpiredJobs(visaJobs, nowMs, MAX_JOB_AGE_DAYS);
  visaJobs = active;
  renderJobsBadge();

  const filtered = getFilteredVisaJobs();
  els.jobsCountLabel.textContent =
    filtered.length === visaJobs.length
      ? `${visaJobs.length} verified`
      : `${filtered.length} of ${visaJobs.length} verified`;

  els.jobsEmptyState.classList.toggle("hidden", filtered.length > 0);
  els.jobsCardsList.innerHTML = "";

  for (const job of filtered) {
    const dateInfo = parseJobDate(job.postedAt, nowMs, MAX_JOB_AGE_DAYS);
    if (!dateInfo) continue;

    const card = document.createElement("article");
    card.className = `job-card${job.applied ? " is-applied" : ""}`;

    // Top row: Title + Freshness age badge
    const top = document.createElement("div");
    top.className = "job-card-top";

    const safeHref = canonicalizeJobUrl(job.applyUrl) || canonicalizeJobUrl(job.sourceUrl) || "#";
    const titleLink = document.createElement("a");
    titleLink.className = "job-title-link";
    titleLink.href = safeHref;
    titleLink.target = "_blank";
    titleLink.rel = "noopener noreferrer";
    titleLink.textContent = job.title;

    const agePill = document.createElement("span");
    agePill.className = "job-age-pill";
    agePill.textContent = formatAgeDaysLabel(dateInfo.ageDays);
    agePill.title = `Posted ${job.postedDateDisplay || dateInfo.displayDate}`;

    top.appendChild(titleLink);
    top.appendChild(agePill);
    card.appendChild(top);

    // Company & Location line
    const metaLine = document.createElement("div");
    metaLine.className = "job-meta-line";
    const compSpan = document.createElement("span");
    compSpan.className = "job-company";
    compSpan.textContent = job.company || "Company";
    metaLine.appendChild(compSpan);

    const metaParts = [job.location];
    if (job.remoteType === "remote" && !/\bremote\b/i.test(job.location || "")) {
      metaParts.push("Remote");
    }
    if (job.salary) metaParts.push(job.salary);
    const restSpan = document.createElement("span");
    restSpan.textContent = metaParts.filter(Boolean).map((p) => `· ${p}`).join(" ");
    metaLine.appendChild(restSpan);
    card.appendChild(metaLine);

    // IT Category & Visa Badges
    const badgesRow = document.createElement("div");
    badgesRow.className = "job-badges-row";
    if (job.itCategory) {
      const itPill = document.createElement("span");
      itPill.className = "job-pill it-cat";
      itPill.textContent = job.itCategory;
      badgesRow.appendChild(itPill);
    }
    const vTypes =
      Array.isArray(job.visaTypes) && job.visaTypes.length > 0
        ? job.visaTypes
        : ["Visa Sponsorship"];
    for (const vt of vTypes.slice(0, 3)) {
      const vPill = document.createElement("span");
      vPill.className = "job-pill visa";
      vPill.textContent = vt;
      badgesRow.appendChild(vPill);
    }
    card.appendChild(badgesRow);

    // Verbatim Visa Sponsorship Proof
    if (job.visaEvidence) {
      const proofBox = document.createElement("div");
      proofBox.className = "job-proof-box";
      const strong = document.createElement("strong");
      strong.textContent = "Visa proof: ";
      const proofText = document.createTextNode(job.visaEvidence);
      proofBox.appendChild(strong);
      proofBox.appendChild(proofText);
      card.appendChild(proofBox);
    }

    if (job.summary && job.summary !== job.visaEvidence) {
      const summaryP = document.createElement("p");
      summaryP.className = "job-summary";
      summaryP.textContent = job.summary;
      card.appendChild(summaryP);
    }

    if (Array.isArray(job.tags) && job.tags.length > 0) {
      const tagsRow = document.createElement("div");
      tagsRow.className = "job-tags-row";
      for (const t of job.tags.slice(0, 5)) {
        const tagEl = document.createElement("span");
        tagEl.className = "job-tech-tag";
        tagEl.textContent = t;
        tagsRow.appendChild(tagEl);
      }
      card.appendChild(tagsRow);
    }

    // Footer: source + date + actions
    const footer = document.createElement("div");
    footer.className = "job-card-footer";

    const sourceMeta = document.createElement("span");
    sourceMeta.className = "job-source-meta";
    sourceMeta.textContent = `${job.sourceName} · ${job.postedDateDisplay || dateInfo.displayDate}`;

    const actions = document.createElement("div");
    actions.className = "job-card-actions";

    const applyLink = document.createElement("a");
    applyLink.className = "job-action-btn primary";
    applyLink.href = safeHref;
    applyLink.target = "_blank";
    applyLink.rel = "noopener noreferrer";
    applyLink.textContent = "Open ↗";

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = `job-action-btn${job.bookmarked ? " saved" : ""}`;
    saveBtn.textContent = job.bookmarked ? "★" : "☆";
    saveBtn.title = job.bookmarked ? "Remove bookmark" : "Bookmark job";
    saveBtn.addEventListener("click", async () => {
      visaJobs = await updateVisaJobStatus(job.id, { bookmarked: !job.bookmarked });
      renderJobsList();
    });

    const appliedBtn = document.createElement("button");
    appliedBtn.type = "button";
    appliedBtn.className = `job-action-btn${job.applied ? " active" : ""}`;
    appliedBtn.textContent = job.applied ? "✓ Applied" : "Apply ✓";
    appliedBtn.title = "Toggle applied status";
    appliedBtn.addEventListener("click", async () => {
      visaJobs = await updateVisaJobStatus(job.id, { applied: !job.applied });
      renderJobsList();
    });

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "job-action-btn";
    delBtn.textContent = "×";
    delBtn.title = "Remove from list";
    delBtn.addEventListener("click", async () => {
      visaJobs = await deleteVisaJob(job.id);
      renderJobsList();
    });

    actions.appendChild(applyLink);
    actions.appendChild(saveBtn);
    actions.appendChild(appliedBtn);
    actions.appendChild(delBtn);

    footer.appendChild(sourceMeta);
    footer.appendChild(actions);
    card.appendChild(footer);

    els.jobsCardsList.appendChild(card);
  }
}

async function startVisaJobScan() {
  if (isScanningJobs) return;

  visaSearchPrefs = await saveVisaSearchPrefs({
    roleQuery: els.jobRoleInput.value.trim(),
    country: els.jobCountrySelect.value,
    maxAgeDays: clampMaxAgeDays(els.jobAgeSelect.value),
    remoteOnly: els.jobRemoteCheck.checked,
  });
  renderWindowNote();

  isScanningJobs = true;
  activeJobScanController = new AbortController();
  sourceProgressMap = new Map();
  scanLogs = [];
  updateScanButtonsUi();
  renderScanStatus(
    settings.apiKey
      ? "Starting multi-platform inspection…"
      : "Scanning live feeds & ATS portals (add Gemini key for AI web search)…"
  );

  try {
    const result = await runAutonomousJobInspection({
      apiKey: settings.apiKey,
      model: settings.model,
      thinkingDepth: settings.thinkingDepth === "deep" ? "deep" : "balanced",
      filters: visaSearchPrefs,
      customSources: customJobSources,
      signal: activeJobScanController.signal,
      onSourceProgress: (prog) => {
        sourceProgressMap.set(prog.sourceId, prog);
        renderScanStatus();
      },
      onLog: appendScanLog,
      onJobsUpdated: ({ jobs }) => {
        visaJobs = jobs;
        renderJobsList();
      },
    });

    lastScanMeta = result.scanMeta;
    renderScanStatus();
    renderJobsList();
  } catch (err) {
    if (err.name === "AbortError") {
      appendScanLog({ source: "Inspector", level: "warn", message: "Scan stopped by user." });
      renderScanStatus(`Scan stopped · ${visaJobs.length} verified in list`);
    } else {
      appendScanLog({ source: "Inspector", level: "error", message: err.message || "Scan failed." });
      renderScanStatus(`Error: ${err.message || "Scan failed."}`);
    }
  } finally {
    isScanningJobs = false;
    activeJobScanController = null;
    updateScanButtonsUi();
  }
}

function stopVisaJobScan() {
  if (activeJobScanController) {
    activeJobScanController.abort();
  }
}

async function runActiveTabScan() {
  if (isScanningJobs) return;

  isScanningJobs = true;
  activeJobScanController = new AbortController();
  sourceProgressMap = new Map([
    ["active_tab", { sourceId: "active_tab", sourceName: "Active Tab", status: "running" }],
  ]);
  updateScanButtonsUi();
  renderScanStatus("Scanning currently active Chrome tab…");

  try {
    const maxDays = clampMaxAgeDays(els.jobAgeSelect.value || visaSearchPrefs.maxAgeDays);
    const res = await inspectActiveChromeTab({
      apiKey: settings.apiKey,
      model: settings.model,
      maxAgeDays: maxDays,
      signal: activeJobScanController.signal,
      onLog: appendScanLog,
    });
    visaJobs = res.allJobs;
    sourceProgressMap.set("active_tab", {
      sourceId: "active_tab",
      sourceName: "Active Tab",
      status: "done",
      matchedCount: res.foundCount,
    });
    renderScanStatus(
      `Active tab complete: ${res.foundCount} verified (${res.newlyAdded.length} new) · ${visaJobs.length} total`
    );
    renderJobsList();
  } catch (err) {
    sourceProgressMap.set("active_tab", {
      sourceId: "active_tab",
      sourceName: "Active Tab",
      status: "error",
      error: err.message,
    });
    appendScanLog({ source: "Active Tab", level: "error", message: err.message });
    renderScanStatus(err.message || "Active tab scan failed.");
  } finally {
    isScanningJobs = false;
    activeJobScanController = null;
    updateScanButtonsUi();
  }
}

async function handleAddCustomSource() {
  const raw = els.customSourceInput.value.trim();
  if (!raw) return;
  const normalized = normalizeCustomSourceInput(raw);
  if (!normalized) {
    appendScanLog({
      source: "Sources",
      level: "warn",
      message: "Enter a valid https:// URL or @handle.",
    });
    renderScanStatus("Enter a valid website URL or @social handle.");
    return;
  }

  if (customJobSources.some((s) => s.url === normalized.url)) {
    els.customSourceInput.value = "";
    return;
  }

  customJobSources = [normalized, ...customJobSources];
  await saveCustomJobSources(customJobSources);
  els.customSourceInput.value = "";
  renderSourcesPanel();
}

async function exportFilteredJobs() {
  const list = getFilteredVisaJobs();
  if (list.length === 0) return;

  const lines = list.map(
    (j, idx) =>
      `${idx + 1}. **${j.title}** — ${j.company} (${j.location}) | Posted: ${
        j.postedDateDisplay
      } | Visa: ${(j.visaTypes || []).join(", ")} | Source: ${j.sourceName}\n   Proof: "${
        j.visaEvidence
      }"\n   Link: ${j.applyUrl}`
  );

  await navigator.clipboard.writeText(
    `# Verified IT Visa-Sponsorship Jobs (<= 15 days)\n\n${lines.join("\n\n")}`
  );
  const prev = els.exportJobsBtn.textContent;
  els.exportJobsBtn.textContent = "Copied!";
  setTimeout(() => {
    els.exportJobsBtn.textContent = prev;
  }, 1400);
}

function askVoxAboutJobs() {
  const list = getFilteredVisaJobs().slice(0, 15);
  switchWorkspace("chat");
  if (list.length === 0) {
    sendChatTurn({
      kind: "text",
      text: "Inspect job websites, portals, and social media accounts for IT jobs with visa sponsorship posted in the last 15 days, add them to my list, and show me the results.",
    });
    return;
  }

  const compact = list
    .map(
      (j, i) =>
        `${i + 1}. ${j.title} at ${j.company} (${j.location}, posted ${j.postedDateDisplay}, visa: ${j.visaEvidence}, url: ${j.applyUrl})`
    )
    .join("\n");

  sendChatTurn({
    kind: "text",
    text: `Here are ${list.length} verified IT visa-sponsorship jobs (all <= 15 days old) from my list. Highlight the strongest matches, visa types, and next steps:\n\n${compact}`,
  });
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
      switchWorkspace("chat");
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
  switchWorkspace("chat");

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

  els.tabChatBtn.addEventListener("click", () => switchWorkspace("chat"));
  els.tabJobsBtn.addEventListener("click", () => switchWorkspace("jobs"));
  els.openJobsWorkspaceBtn?.addEventListener("click", () => switchWorkspace("jobs"));

  els.newChatBtn.addEventListener("click", startNewConversation);
  els.settingsBtn.addEventListener("click", openSettingsDrawer);
  els.historyBtn.addEventListener("click", openHistoryDrawer);
  els.closeSettingsBtn.addEventListener("click", closeAllDrawers);
  els.closeHistoryBtn.addEventListener("click", closeAllDrawers);
  els.drawerBackdrop.addEventListener("click", closeAllDrawers);

  els.composerErrorClose.addEventListener("click", hideBanner);
  els.openMicSetupBtn.addEventListener("click", openPermissionsTab);
  els.settingsMicBtn.addEventListener("click", openPermissionsTab);

  // Visa Jobs Workspace events
  els.toggleSourcesBtn.addEventListener("click", () => {
    const isHidden = els.sourcesPanel.classList.toggle("hidden");
    els.toggleSourcesBtn.setAttribute("aria-expanded", String(!isHidden));
  });

  els.jobRoleInput.addEventListener("change", async () => {
    visaSearchPrefs = await saveVisaSearchPrefs({
      roleQuery: els.jobRoleInput.value.trim(),
    });
  });

  els.jobCountrySelect.addEventListener("change", async () => {
    visaSearchPrefs = await saveVisaSearchPrefs({
      country: els.jobCountrySelect.value,
    });
  });

  els.jobAgeSelect.addEventListener("change", async () => {
    visaSearchPrefs = await saveVisaSearchPrefs({
      maxAgeDays: clampMaxAgeDays(els.jobAgeSelect.value),
    });
    renderWindowNote();
    renderJobsList();
  });

  els.jobRemoteCheck.addEventListener("change", async () => {
    visaSearchPrefs = await saveVisaSearchPrefs({
      remoteOnly: els.jobRemoteCheck.checked,
    });
  });

  els.addCustomSourceBtn.addEventListener("click", handleAddCustomSource);
  els.customSourceInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleAddCustomSource();
    }
  });

  els.startJobScanBtn.addEventListener("click", startVisaJobScan);
  els.stopJobScanBtn.addEventListener("click", stopVisaJobScan);
  els.scanTabBtn.addEventListener("click", runActiveTabScan);

  els.listFilterInput.addEventListener("input", renderJobsList);
  els.listSourceFilter.addEventListener("change", renderJobsList);
  els.listSavedOnlyBtn.addEventListener("click", () => {
    savedOnlyFilter = !savedOnlyFilter;
    els.listSavedOnlyBtn.classList.toggle("active", savedOnlyFilter);
    els.listSavedOnlyBtn.textContent = savedOnlyFilter ? "★ Saved" : "☆ Saved";
    renderJobsList();
  });

  els.sendJobsToChatBtn.addEventListener("click", askVoxAboutJobs);
  els.exportJobsBtn.addEventListener("click", exportFilteredJobs);
  els.clearJobsBtn.addEventListener("click", async () => {
    visaJobs = await clearVisaJobs();
    renderJobsList();
  });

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
      switchWorkspace("chat");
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
      enableJobTools: els.settingsJobTools.checked,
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

  const jobsState = await loadVisaJobsState();
  visaJobs = jobsState.jobs;
  customJobSources = jobsState.customSources;
  visaSearchPrefs = jobsState.searchPrefs;
  lastScanMeta = jobsState.lastScanMeta;

  els.jobRoleInput.value = visaSearchPrefs.roleQuery || "";
  els.jobCountrySelect.value = visaSearchPrefs.country || "";
  els.jobAgeSelect.value = String(clampMaxAgeDays(visaSearchPrefs.maxAgeDays));
  els.jobRemoteCheck.checked = Boolean(visaSearchPrefs.remoteOnly);

  wireEvents();
  await refreshMicPermission();
  renderConversation();
  updateComposerButtons();
  renderWindowNote();
  renderSourcesPanel();
  renderScanStatus();
  renderJobsList();
}

init().catch((err) => {
  console.error("[Vox] Initialization failed:", err);
});

