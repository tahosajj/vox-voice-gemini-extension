import {
  DEFAULT_SETTINGS,
  createSession,
  deleteAudioClips,
  getAudioClip,
  loadSessions,
  loadSettings,
  saveAudioClip,
  saveSessions,
  saveSettings,
  setActiveSessionId,
} from "./storage.js";
import {
  VoiceRecorder,
  checkMicrophonePermission,
  formatDuration,
} from "./audio-recorder.js";
import {
  SpeechTranscriber,
  checkOnDeviceAvailability,
  installOnDeviceLanguagePack,
  isSpeechRecognitionSupported,
} from "./speech-transcriber.js";
import {
  SUPPORTED_LANGUAGES,
  buildSessionMarkdownExport,
  buildSessionSrtExport,
  buildSessionTextExport,
  buildSrtFromEntry,
  cleanTranscriptText,
  countWords,
  getLanguageMeta,
  isRtlLanguage,
  joinTranscriptParts,
} from "./transcript-utils.js";

// --- State ---
let settings = { ...DEFAULT_SETTINGS };
let sessions = [];
let activeSessionId = null;
let micPermissionState = "unknown";
let isRecordingSession = false;
let appendTargetEntryId = null;
let editingEntryId = null;
let activeAudioPlayback = null; // { audioEl, btnEl, progressEl, entryId }
let activeSpeechEntryId = null;
let standaloneTimerInterval = null;
let standaloneStartedAt = 0;

const recorder = new VoiceRecorder();
const transcriber = new SpeechTranscriber();
const clipUrlCache = new Map(); // entryId -> objectURL

// --- DOM References ---
const els = {
  quickLangSelect: document.getElementById("quick-lang-select"),
  historyBtn: document.getElementById("history-btn"),
  newSessionBtn: document.getElementById("new-session-btn"),
  settingsBtn: document.getElementById("settings-btn"),

  sessionToolbar: document.getElementById("session-toolbar"),
  sessionStats: document.getElementById("session-stats"),
  copyAllBtn: document.getElementById("copy-all-btn"),
  exportTxtBtn: document.getElementById("export-txt-btn"),
  exportSrtBtn: document.getElementById("export-srt-btn"),
  exportMdBtn: document.getElementById("export-md-btn"),

  workspaceScroll: document.getElementById("workspace-scroll"),
  emptyState: document.getElementById("empty-state"),
  unsupportedCard: document.getElementById("unsupported-card"),
  micSetupCard: document.getElementById("mic-setup-card"),
  micSetupTitle: document.getElementById("mic-setup-title"),
  micSetupDesc: document.getElementById("mic-setup-desc"),
  openMicSetupBtn: document.getElementById("open-mic-setup-btn"),
  starterGroup: document.getElementById("starter-group"),
  heroRecordBtn: document.getElementById("hero-record-btn"),
  entriesList: document.getElementById("entries-list"),

  liveTranscriptCard: document.getElementById("live-transcript-card"),
  liveStatusPill: document.getElementById("live-status-pill"),
  liveLangTag: document.getElementById("live-lang-tag"),
  liveWordCount: document.getElementById("live-word-count"),
  liveTranscriptBody: document.getElementById("live-transcript-body"),
  liveCommittedText: document.getElementById("live-committed-text"),
  liveInterimText: document.getElementById("live-interim-text"),

  composerError: document.getElementById("composer-error"),
  composerErrorText: document.getElementById("composer-error-text"),
  composerErrorAction: document.getElementById("composer-error-action"),
  composerErrorClose: document.getElementById("composer-error-close"),

  composerIdle: document.getElementById("composer-idle"),
  textInput: document.getElementById("text-input"),
  addNoteBtn: document.getElementById("add-note-btn"),
  recordBtn: document.getElementById("record-btn"),

  composerRecording: document.getElementById("composer-recording"),
  recLiveDot: document.getElementById("rec-live-dot"),
  recTimer: document.getElementById("rec-timer"),
  waveformCanvas: document.getElementById("waveform-canvas"),
  recCancelBtn: document.getElementById("rec-cancel-btn"),
  recPauseBtn: document.getElementById("rec-pause-btn"),
  recDoneBtn: document.getElementById("rec-done-btn"),
  composerHint: document.getElementById("composer-hint"),

  drawerBackdrop: document.getElementById("drawer-backdrop"),
  settingsDrawer: document.getElementById("settings-drawer"),
  closeSettingsBtn: document.getElementById("close-settings-btn"),
  settingsLanguage: document.getElementById("settings-language"),
  settingsRecognitionMode: document.getElementById("settings-recognition-mode"),
  ondeviceStatusRow: document.getElementById("ondevice-status-row"),
  ondeviceStatusBadge: document.getElementById("ondevice-status-badge"),
  installPackBtn: document.getElementById("install-pack-btn"),
  recordingTargetSegmented: document.getElementById("recording-target-segmented"),
  settingsSaveAudio: document.getElementById("settings-save-audio"),
  settingsAutoCopy: document.getElementById("settings-auto-copy"),
  settingsAutoCapitalize: document.getElementById("settings-auto-capitalize"),
  settingsAutoRestart: document.getElementById("settings-auto-restart"),
  themeSegmented: document.getElementById("theme-segmented"),
  settingsMicState: document.getElementById("settings-mic-state"),
  settingsMicBtn: document.getElementById("settings-mic-btn"),
  saveSettingsBtn: document.getElementById("save-settings-btn"),

  historyDrawer: document.getElementById("history-drawer"),
  closeHistoryBtn: document.getElementById("close-history-btn"),
  historySearchInput: document.getElementById("history-search-input"),
  historyList: document.getElementById("history-list"),
  clearHistoryBtn: document.getElementById("clear-history-btn"),
};

// --- Helpers ---
function makeId(prefix = "tr") {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function getActiveSession() {
  return sessions.find((s) => s.id === activeSessionId) || null;
}

function ensureActiveSession() {
  let session = getActiveSession();
  if (!session) {
    session = createSession(settings.language);
    sessions.unshift(session);
    activeSessionId = session.id;
  }
  return session;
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
    els.workspaceScroll.scrollTop = els.workspaceScroll.scrollHeight;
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
  els.addNoteBtn.classList.toggle("hidden", !hasText || isRecordingSession);
  els.recordBtn.classList.toggle("hidden", isRecordingSession);
}

function setHint(text) {
  els.composerHint.textContent = text;
}

function flashHint(tempText, ms = 2000) {
  setHint(tempText);
  setTimeout(() => {
    if (!isRecordingSession && els.composerHint.textContent === tempText) {
      setHint("Tap mic to transcribe · Alt+R shortcut");
    }
  }, ms);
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
  if (!cleaned) return "Voice transcription";
  return cleaned.length > 44 ? `${cleaned.slice(0, 44)}…` : cleaned;
}

function safeSlug(text) {
  const base = String(text || "vox-transcript")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return base || "vox-transcript";
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadTextFile(text, filename, mimeType = "text/plain;charset=utf-8") {
  const blob = new Blob([text], { type: mimeType });
  downloadBlob(blob, filename);
}

async function copyTextToClipboard(text) {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

// --- Language Selectors ---
function populateLanguageSelects() {
  els.quickLangSelect.innerHTML = "";
  els.settingsLanguage.innerHTML = "";

  for (const lang of SUPPORTED_LANGUAGES) {
    const quickOpt = document.createElement("option");
    quickOpt.value = lang.code;
    quickOpt.textContent = lang.short;
    els.quickLangSelect.appendChild(quickOpt);

    const fullOpt = document.createElement("option");
    fullOpt.value = lang.code;
    fullOpt.textContent = lang.label;
    els.settingsLanguage.appendChild(fullOpt);
  }

  els.quickLangSelect.value = settings.language || "en-US";
  els.settingsLanguage.value = settings.language || "en-US";
}

// --- Permissions & On-Device Pack Helpers ---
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

  renderWorkspaceVisibility();
}

function openPermissionsTab() {
  chrome.tabs.create({ url: chrome.runtime.getURL("permissions.html") });
}

async function refreshOnDevicePackStatus() {
  const mode = els.settingsRecognitionMode.value;
  els.ondeviceStatusRow.classList.toggle("hidden", mode !== "on-device");
  if (mode !== "on-device") return;

  const lang = els.settingsLanguage.value || settings.language;
  els.ondeviceStatusBadge.className = "mic-state-badge";
  els.ondeviceStatusBadge.textContent = "Checking…";
  els.installPackBtn.classList.add("hidden");

  const status = await checkOnDeviceAvailability(lang);
  if (status === "available") {
    els.ondeviceStatusBadge.textContent = "Ready on device";
    els.ondeviceStatusBadge.classList.add("granted");
  } else if (status === "downloadable") {
    els.ondeviceStatusBadge.textContent = "Downloadable for offline use";
    els.installPackBtn.classList.remove("hidden");
  } else if (status === "downloading") {
    els.ondeviceStatusBadge.textContent = "Downloading pack…";
  } else if (status === "unsupported") {
    els.ondeviceStatusBadge.textContent = "Requires Chrome 139+";
    els.ondeviceStatusBadge.classList.add("denied");
  } else {
    els.ondeviceStatusBadge.textContent = "Unavailable for this language";
    els.ondeviceStatusBadge.classList.add("denied");
  }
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

// --- Audio Playback & Browser Readback ---
function playSvg() {
  return `<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="7 4 20 12 7 20 7 4"/></svg>`;
}

function pauseSvg() {
  return `<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>`;
}

function stopAnyPlayback() {
  if (activeAudioPlayback) {
    try {
      activeAudioPlayback.audioEl.pause();
    } catch {
      // ignore
    }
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
  if (activeSpeechEntryId) {
    const prevBtn = document.querySelector(`[data-speak-entry="${activeSpeechEntryId}"]`);
    if (prevBtn) prevBtn.classList.remove("active");
    activeSpeechEntryId = null;
  }
}

async function toggleAudioPlayback(entryId, btnEl, progressEl) {
  if (activeAudioPlayback && activeAudioPlayback.entryId === entryId) {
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

  let url = clipUrlCache.get(entryId);
  if (!url) {
    const blob = await getAudioClip(entryId);
    if (!blob) {
      btnEl.disabled = true;
      return;
    }
    url = URL.createObjectURL(blob);
    clipUrlCache.set(entryId, url);
  }

  const audio = new Audio(url);
  activeAudioPlayback = { audioEl: audio, btnEl, progressEl, entryId };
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

function toggleSpeakEntry(entry, btnEl) {
  const wasSame = activeSpeechEntryId === entry.id;
  stopAnyPlayback();
  if (wasSame) return;

  const text = String(entry.text || "").trim();
  if (!text || !window.speechSynthesis) return;

  activeSpeechEntryId = entry.id;
  if (btnEl) btnEl.classList.add("active");

  const utter = new SpeechSynthesisUtterance(text);
  if (entry.language && entry.language !== "auto") {
    utter.lang = entry.language;
  }
  utter.onend = () => {
    if (btnEl) btnEl.classList.remove("active");
    if (activeSpeechEntryId === entry.id) activeSpeechEntryId = null;
  };
  utter.onerror = () => {
    if (btnEl) btnEl.classList.remove("active");
    if (activeSpeechEntryId === entry.id) activeSpeechEntryId = null;
  };
  window.speechSynthesis.speak(utter);
}

// --- Rendering ---
function renderWorkspaceVisibility() {
  const session = getActiveSession();
  const hasEntries = Boolean(session && session.entries.length > 0);
  const showList = hasEntries || isRecordingSession;
  const speechOk = isSpeechRecognitionSupported();

  els.emptyState.classList.toggle("hidden", showList);
  els.entriesList.classList.toggle("hidden", !showList);
  els.sessionToolbar.classList.toggle("hidden", !hasEntries);

  if (!showList) {
    els.unsupportedCard.classList.toggle("hidden", speechOk);

    if (!speechOk) {
      els.micSetupCard.classList.add("hidden");
      els.starterGroup.classList.add("hidden");
    } else {
      const needsMicSetup = micPermissionState !== "granted";
      els.micSetupCard.classList.toggle("hidden", !needsMicSetup);
      els.micSetupCard.classList.toggle("warning-card", micPermissionState === "denied");

      if (micPermissionState === "denied") {
        els.micSetupTitle.textContent = "Microphone access blocked";
        els.micSetupDesc.textContent =
          "Microphone permission is blocked for this extension. Open Mic Setup to allow it.";
      } else {
        els.micSetupTitle.textContent = "One-time microphone setup";
        els.micSetupDesc.textContent =
          "Chrome requires granting microphone access in a browser tab once before transcribing inside the side panel.";
      }

      els.starterGroup.classList.toggle("hidden", micPermissionState === "denied");
    }
  }

  if (hasEntries && session) {
    const takes = session.entries.length;
    const totalWords = session.entries.reduce(
      (sum, entry) => sum + countWords(entry.text),
      0
    );
    els.sessionStats.textContent = `${takes} take${takes === 1 ? "" : "s"} · ${totalWords} word${
      totalWords === 1 ? "" : "s"
    }`;
  }
}

function buildEntryElement(entry) {
  const card = document.createElement("article");
  card.className = "transcript-card";
  card.dataset.entryId = entry.id;

  const langMeta = getLanguageMeta(entry.language || settings.language);
  const words = countWords(entry.text);

  // Header
  const header = document.createElement("div");
  header.className = "card-header";

  const meta = document.createElement("div");
  meta.className = "card-meta";

  const langTag = document.createElement("span");
  langTag.className = "lang-tag";
  langTag.textContent = entry.source === "note" ? "NOTE" : langMeta.short;
  meta.appendChild(langTag);

  const timeEl = document.createElement("span");
  timeEl.className = "card-time";
  timeEl.textContent = new Date(entry.createdAt || Date.now()).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  meta.appendChild(timeEl);

  const wordTag = document.createElement("span");
  wordTag.className = "word-count-tag";
  wordTag.textContent = `· ${words} word${words === 1 ? "" : "s"}`;
  meta.appendChild(wordTag);

  const topActions = document.createElement("div");
  topActions.className = "card-top-actions";

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "card-mini-btn";
  copyBtn.textContent = "Copy";
  copyBtn.title = "Copy transcript";
  copyBtn.addEventListener("click", async () => {
    const ok = await copyTextToClipboard(entry.text || "");
    if (ok) {
      copyBtn.textContent = "Copied";
      setTimeout(() => {
        copyBtn.textContent = "Copy";
      }, 1300);
    }
  });

  const editBtn = document.createElement("button");
  editBtn.type = "button";
  editBtn.className = "card-mini-btn";
  editBtn.textContent = editingEntryId === entry.id ? "Editing" : "Edit";
  editBtn.title = "Edit transcript text";
  editBtn.addEventListener("click", () => {
    editingEntryId = editingEntryId === entry.id ? null : entry.id;
    updateRenderedEntry(entry);
  });

  const delBtn = document.createElement("button");
  delBtn.type = "button";
  delBtn.className = "card-mini-btn danger";
  delBtn.innerHTML = "&times;";
  delBtn.title = "Delete entry";
  delBtn.setAttribute("aria-label", "Delete entry");
  delBtn.addEventListener("click", () => deleteEntryById(entry.id));

  topActions.appendChild(copyBtn);
  topActions.appendChild(editBtn);
  topActions.appendChild(delBtn);

  header.appendChild(meta);
  header.appendChild(topActions);
  card.appendChild(header);

  // Audio mini player (if saved WAV clip exists)
  if (entry.hasAudio) {
    const player = document.createElement("div");
    player.className = "voice-player";

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "voice-play-btn";
    playBtn.setAttribute("aria-label", "Play recorded audio");
    playBtn.innerHTML = playSvg();

    const track = document.createElement("div");
    track.className = "voice-track";
    const progress = document.createElement("div");
    progress.className = "voice-progress";
    track.appendChild(progress);

    track.addEventListener("click", (e) => {
      if (!activeAudioPlayback || activeAudioPlayback.entryId !== entry.id) return;
      const audio = activeAudioPlayback.audioEl;
      if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
      const rect = track.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      audio.currentTime = ratio * audio.duration;
      progress.style.width = `${ratio * 100}%`;
    });

    const dur = document.createElement("span");
    dur.className = "voice-duration";
    dur.textContent = formatDuration(entry.audioDurationMs || 0);

    const dlWavBtn = document.createElement("button");
    dlWavBtn.type = "button";
    dlWavBtn.className = "audio-dl-btn";
    dlWavBtn.title = "Download audio (.wav)";
    dlWavBtn.setAttribute("aria-label", "Download audio");
    dlWavBtn.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
        <polyline points="7 10 12 15 17 10" />
        <line x1="12" y1="15" x2="12" y2="3" />
      </svg>
    `;
    dlWavBtn.addEventListener("click", async () => {
      const blob = await getAudioClip(entry.id);
      if (!blob) {
        showBanner("Audio clip is no longer in local storage.");
        return;
      }
      const ext = entry.audioMimeType === "audio/webm" ? "webm" : "wav";
      downloadBlob(blob, `${safeSlug(deriveTitle(entry.text))}.${ext}`);
    });

    playBtn.addEventListener("click", () => {
      toggleAudioPlayback(entry.id, playBtn, progress);
    });

    player.appendChild(playBtn);
    player.appendChild(track);
    player.appendChild(dur);
    player.appendChild(dlWavBtn);
    card.appendChild(player);
  }

  // Body (view or inline edit)
  if (editingEntryId === entry.id) {
    const editWrap = document.createElement("div");
    editWrap.className = "inline-edit-wrap";

    const textarea = document.createElement("textarea");
    textarea.className = "textarea-input";
    textarea.rows = 4;
    textarea.dir = "auto";
    textarea.value = entry.text || "";

    const actions = document.createElement("div");
    actions.className = "inline-edit-actions";

    const cancelEditBtn = document.createElement("button");
    cancelEditBtn.type = "button";
    cancelEditBtn.className = "secondary-btn compact-btn";
    cancelEditBtn.textContent = "Cancel";
    cancelEditBtn.addEventListener("click", () => {
      editingEntryId = null;
      updateRenderedEntry(entry);
    });

    const saveEditBtn = document.createElement("button");
    saveEditBtn.type = "button";
    saveEditBtn.className = "primary-btn compact-btn";
    saveEditBtn.textContent = "Save";

    const commitEdit = async () => {
      const nextText = textarea.value.trim();
      entry.text = nextText;
      entry.updatedAt = Date.now();
      editingEntryId = null;

      const session = getActiveSession();
      if (session) {
        if (session.entries[0]?.id === entry.id && nextText) {
          session.title = deriveTitle(nextText);
        }
        session.updatedAt = Date.now();
        await saveSessions(sessions, activeSessionId);
      }
      renderWorkspaceVisibility();
      updateRenderedEntry(entry);
    };

    saveEditBtn.addEventListener("click", commitEdit);
    textarea.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        commitEdit();
      }
    });

    actions.appendChild(cancelEditBtn);
    actions.appendChild(saveEditBtn);
    editWrap.appendChild(textarea);
    editWrap.appendChild(actions);
    card.appendChild(editWrap);

    requestAnimationFrame(() => textarea.focus());
  } else {
    const body = document.createElement("div");
    body.className = "transcript-text";
    body.dir = "auto";
    if (entry.text && entry.text.trim()) {
      body.textContent = entry.text;
    } else {
      body.classList.add("empty-note");
      body.textContent = "(No speech detected)";
    }
    card.appendChild(body);
  }

  // Footer quick actions
  const footer = document.createElement("div");
  footer.className = "card-footer-actions";

  const continueBtn = document.createElement("button");
  continueBtn.type = "button";
  continueBtn.className = "msg-action-btn";
  continueBtn.title = "Continue dictating into this card";
  continueBtn.innerHTML = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
    </svg>
    <span>Continue</span>
  `;
  continueBtn.addEventListener("click", () => startTranscription({ targetEntryId: entry.id }));

  const speakBtn = document.createElement("button");
  speakBtn.type = "button";
  speakBtn.className = "msg-action-btn";
  speakBtn.setAttribute("data-speak-entry", entry.id);
  speakBtn.title = "Read aloud with browser speech";
  speakBtn.innerHTML = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
      <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>
    </svg>
    <span>Listen</span>
  `;
  if (activeSpeechEntryId === entry.id) speakBtn.classList.add("active");
  speakBtn.addEventListener("click", () => toggleSpeakEntry(entry, speakBtn));

  const dlTxtBtn = document.createElement("button");
  dlTxtBtn.type = "button";
  dlTxtBtn.className = "msg-action-btn";
  dlTxtBtn.title = "Download .txt";
  dlTxtBtn.innerHTML = `<span>.TXT</span>`;
  dlTxtBtn.addEventListener("click", () => {
    downloadTextFile(entry.text || "", `${safeSlug(deriveTitle(entry.text))}.txt`);
  });

  const dlSrtBtn = document.createElement("button");
  dlSrtBtn.type = "button";
  dlSrtBtn.className = "msg-action-btn";
  dlSrtBtn.title = "Download .srt subtitles";
  dlSrtBtn.innerHTML = `<span>.SRT</span>`;
  dlSrtBtn.addEventListener("click", () => {
    const srt = buildSrtFromEntry(entry);
    if (srt) {
      downloadTextFile(srt, `${safeSlug(deriveTitle(entry.text))}.srt`);
    }
  });

  footer.appendChild(continueBtn);
  footer.appendChild(speakBtn);
  footer.appendChild(dlTxtBtn);
  footer.appendChild(dlSrtBtn);
  card.appendChild(footer);

  return card;
}

function renderSession() {
  renderWorkspaceVisibility();
  const session = getActiveSession();
  els.entriesList.innerHTML = "";
  if (!session) return;

  for (const entry of session.entries) {
    els.entriesList.appendChild(buildEntryElement(entry));
  }
  scrollToBottom();
}

function updateRenderedEntry(entry) {
  const existing = els.entriesList.querySelector(`[data-entry-id="${entry.id}"]`);
  const fresh = buildEntryElement(entry);
  if (existing) {
    existing.replaceWith(fresh);
  } else {
    els.entriesList.appendChild(fresh);
  }
}

async function deleteEntryById(entryId) {
  const session = getActiveSession();
  if (!session) return;
  revokeClipUrls([entryId]);
  deleteAudioClips([entryId]).catch(() => {});
  session.entries = session.entries.filter((e) => e.id !== entryId);
  if (session.entries.length === 0) {
    session.title = "New transcription";
  } else {
    session.title = deriveTitle(session.entries[0].text);
  }
  session.updatedAt = Date.now();
  await saveSessions(sessions, activeSessionId);
  renderSession();
}

// --- Live Recording & Transcription Flow ---
function updateLivePreview({ committedText = "", interimText = "", state = "listening" } = {}) {
  els.liveCommittedText.textContent = committedText;
  els.liveInterimText.textContent = interimText ? ` ${interimText}` : "";
  const combined = `${committedText} ${interimText}`.trim();
  const words = countWords(combined);
  els.liveWordCount.textContent = `${words} word${words === 1 ? "" : "s"}`;

  const isPaused = state === "paused";
  els.liveStatusPill.textContent = isPaused ? "Paused" : "Listening";
  els.liveStatusPill.classList.toggle("paused", isPaused);
  els.recLiveDot.classList.toggle("paused", isPaused);
  scrollToBottom();
}

function setRecordingUi(active) {
  isRecordingSession = active;
  els.composerRecording.classList.toggle("hidden", !active);
  els.composerIdle.classList.toggle("hidden", active);
  els.liveTranscriptCard.classList.toggle("hidden", !active);
  updateComposerButtons();
  renderWorkspaceVisibility();
}

function startStandaloneTimer() {
  stopStandaloneTimer();
  standaloneStartedAt = Date.now();
  els.recTimer.textContent = "0:00";
  standaloneTimerInterval = setInterval(() => {
    if (isRecordingSession) {
      els.recTimer.textContent = formatDuration(Date.now() - standaloneStartedAt);
    }
  }, 150);
}

function stopStandaloneTimer() {
  if (standaloneTimerInterval !== null) {
    clearInterval(standaloneTimerInterval);
    standaloneTimerInterval = null;
  }
}

function handleTranscriptionError(err) {
  if (err?.code === "NO_MICROPHONE" && recorder.isRecording) {
    // Some audio drivers lock exclusive mic access when getUserMedia is open;
    // release recorder and retry speech recognition standalone.
    recorder.cancel();
    drawWaveform(new Array(24).fill(0.12));
    startStandaloneTimer();
    try {
      transcriber.start({
        language: settings.language,
        recognitionMode: settings.recognitionMode,
        autoRestart: settings.autoRestart,
        autoCapitalize: settings.autoCapitalize,
        getElapsedMs: () => Date.now() - standaloneStartedAt,
        onUpdate: updateLivePreview,
        onStatus: handleTranscriberStatus,
        onError: handleFatalSpeechError,
      });
      flashHint("Live text mode (audio driver exclusive)", 2600);
      return;
    } catch (retryErr) {
      handleFatalSpeechError(retryErr);
      return;
    }
  }
  handleFatalSpeechError(err);
}

function handleTranscriberStatus(status) {
  if (!isRecordingSession) return;
  if (status === "paused") {
    setHint("Paused · Tap ▶ to resume or ✓ to finish");
  } else if (status === "silence") {
    setHint("Listening… (waiting for speech)");
  } else if (status === "listening") {
    setHint("Listening live… Tap ✓ to finish or ✕ to cancel");
  }
}

function handleFatalSpeechError(err) {
  recorder.cancel();
  transcriber.cancel();
  stopStandaloneTimer();
  setRecordingUi(false);
  appendTargetEntryId = null;
  setHint("Tap mic to transcribe · Alt+R shortcut");

  if (err?.code === "PERMISSION_DENIED") {
    micPermissionState = "denied";
    refreshMicPermission();
    showBanner("Microphone permission is needed to transcribe.", {
      actionLabel: "Allow Mic",
      onAction: openPermissionsTab,
    });
  } else if (err?.code === "ON_DEVICE_UNAVAILABLE") {
    showBanner(err.message, {
      actionLabel: "Use Standard",
      onAction: async () => {
        settings = await saveSettings({ recognitionMode: "auto" });
      },
    });
  } else {
    showBanner(err?.message || "Transcription failed.");
  }
}

async function startTranscription({ targetEntryId = null } = {}) {
  if (isRecordingSession) return;
  hideBanner();
  stopAnyPlayback();

  if (!isSpeechRecognitionSupported()) {
    showBanner("Speech Recognition is unavailable in this browser. Use Google Chrome or Microsoft Edge.");
    return;
  }

  appendTargetEntryId = targetEntryId;
  const langMeta = getLanguageMeta(settings.language);
  els.liveLangTag.textContent = langMeta.short;
  els.liveTranscriptBody.dir = langMeta.dir || "auto";
  els.liveCommittedText.textContent = "";
  els.liveInterimText.textContent = "";
  els.liveWordCount.textContent = "0 words";
  els.recPauseBtn.innerHTML = pauseSvg();
  els.recTimer.textContent = "0:00";

  let recorderStarted = false;
  try {
    await recorder.start({
      captureAudio: Boolean(settings.saveAudio) && !targetEntryId,
      onLevel: drawWaveform,
      onTick: (ms) => {
        els.recTimer.textContent = formatDuration(ms);
      },
    });
    recorderStarted = true;
    micPermissionState = "granted";
    refreshMicPermission();
  } catch (err) {
    if (err.code === "PERMISSION_DENIED") {
      micPermissionState = "denied";
      refreshMicPermission();
      showBanner("Microphone permission is needed for this extension.", {
        actionLabel: "Allow Mic",
        onAction: openPermissionsTab,
      });
      appendTargetEntryId = null;
      return;
    }
    // If waveform/recorder couldn't start (e.g. non-fatal), fallback to timer + speech API
    startStandaloneTimer();
  }

  setRecordingUi(true);
  updateLivePreview({ committedText: "", interimText: "", state: "listening" });
  setHint("Listening live… Tap ✓ to finish or ✕ to cancel");

  try {
    transcriber.start({
      language: settings.language,
      recognitionMode: settings.recognitionMode,
      autoRestart: settings.autoRestart,
      autoCapitalize: settings.autoCapitalize,
      getElapsedMs: () =>
        recorderStarted ? recorder.getElapsedMs() : Date.now() - standaloneStartedAt,
      onUpdate: updateLivePreview,
      onStatus: handleTranscriberStatus,
      onError: handleTranscriptionError,
    });
  } catch (err) {
    handleFatalSpeechError(err);
  }
}

async function togglePauseResumeRecording() {
  if (!isRecordingSession) return;
  if (transcriber.state === "listening") {
    recorder.pause();
    await transcriber.pause();
    els.recPauseBtn.innerHTML = playSvg();
    updateLivePreview({
      committedText: transcriber.committedText,
      interimText: transcriber.interimText,
      state: "paused",
    });
  } else if (transcriber.state === "paused") {
    recorder.resume();
    transcriber.resume();
    els.recPauseBtn.innerHTML = pauseSvg();
    updateLivePreview({
      committedText: transcriber.committedText,
      interimText: transcriber.interimText,
      state: "listening",
    });
  }
}

async function finishTranscription() {
  if (!isRecordingSession) return;

  const targetEntryId = appendTargetEntryId;
  appendTargetEntryId = null;

  if (recorder.isRecording) {
    recorder.pause();
  }
  const speechRes = await transcriber.stop();
  const audioRes = recorder.isRecording ? await recorder.stop() : null;
  stopStandaloneTimer();
  setRecordingUi(false);

  const finalText = String(speechRes?.text || "").trim();
  const finalSegments = Array.isArray(speechRes?.segments) ? speechRes.segments : [];
  const durationMs = audioRes?.durationMs || 0;

  if (!finalText && !audioRes?.blob) {
    flashHint("No speech captured", 1800);
    return;
  }

  const session = ensureActiveSession();
  const isRtl = isRtlLanguage(settings.language);
  let targetEntry = null;

  if (targetEntryId) {
    targetEntry = session.entries.find((e) => e.id === targetEntryId) || null;
  } else if (settings.recordingTarget === "append" && session.entries.length > 0) {
    targetEntry = session.entries[session.entries.length - 1];
  }

  if (targetEntry && finalText) {
    const baseOffset = Number(targetEntry.audioDurationMs) || 0;
    const offsetSegments = finalSegments.map((seg) => ({
      text: seg.text,
      startMs: baseOffset + seg.startMs,
      endMs: baseOffset + seg.endMs,
    }));
    targetEntry.text = joinTranscriptParts(targetEntry.text, finalText, {
      autoCapitalize: settings.autoCapitalize,
      isRtl,
    });
    targetEntry.segments = [...(targetEntry.segments || []), ...offsetSegments];
    targetEntry.audioDurationMs = baseOffset + durationMs;
    targetEntry.updatedAt = Date.now();
  } else {
    const newEntry = {
      id: makeId("tr"),
      text: finalText,
      segments: finalSegments,
      language: settings.language,
      hasAudio: Boolean(audioRes?.blob),
      audioDurationMs: durationMs,
      audioMimeType: audioRes?.mimeType || "audio/wav",
      source: "voice",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    if (audioRes?.blob) {
      await saveAudioClip(newEntry.id, audioRes.blob).catch((e) =>
        console.warn("[Vox] Could not store audio clip in IndexedDB:", e)
      );
    }

    session.entries.push(newEntry);
    targetEntry = newEntry;
  }

  if (session.entries.length > 0 && session.entries[0]?.text) {
    session.title = deriveTitle(session.entries[0].text);
  }
  session.language = settings.language;
  session.updatedAt = Date.now();

  await saveSessions(sessions, activeSessionId);
  renderSession();

  if (settings.autoCopy && targetEntry?.text) {
    const copied = await copyTextToClipboard(targetEntry.text);
    if (copied) {
      flashHint("Transcript saved & copied to clipboard ✓", 2400);
      return;
    }
  }
  flashHint("Transcript saved ✓", 1800);
}

function cancelTranscription() {
  if (!isRecordingSession) return;
  recorder.cancel();
  transcriber.cancel();
  stopStandaloneTimer();
  appendTargetEntryId = null;
  setRecordingUi(false);
  setHint("Tap mic to transcribe · Alt+R shortcut");
}

// --- Manual Note Composer ---
async function addManualNote(rawText) {
  const cleaned = cleanTranscriptText(rawText, {
    autoCapitalize: settings.autoCapitalize,
    isRtl: isRtlLanguage(settings.language),
  });
  if (!cleaned) return;

  const session = ensureActiveSession();
  const entry = {
    id: makeId("note"),
    text: cleaned,
    segments: [],
    language: settings.language,
    hasAudio: false,
    audioDurationMs: 0,
    audioMimeType: null,
    source: "note",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  session.entries.push(entry);
  if (session.entries.length === 1) {
    session.title = deriveTitle(cleaned);
  }
  session.updatedAt = Date.now();
  await saveSessions(sessions, activeSessionId);
  renderSession();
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
  refreshOnDevicePackStatus();
  els.historyDrawer.classList.add("hidden");
  els.settingsDrawer.classList.remove("hidden");
  els.drawerBackdrop.classList.remove("hidden");
}

function openHistoryDrawer() {
  els.historySearchInput.value = "";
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
  els.settingsLanguage.value = settings.language || "en-US";
  els.settingsRecognitionMode.value = settings.recognitionMode || "auto";
  setSegmentedActive(
    els.recordingTargetSegmented,
    settings.recordingTarget || "new"
  );
  els.settingsSaveAudio.checked = Boolean(settings.saveAudio);
  els.settingsAutoCopy.checked = Boolean(settings.autoCopy);
  els.settingsAutoCapitalize.checked = Boolean(settings.autoCapitalize);
  els.settingsAutoRestart.checked = Boolean(settings.autoRestart);
  setSegmentedActive(els.themeSegmented, settings.theme || "system");
}

function renderHistoryList(query = "") {
  const list = els.historyList;
  list.innerHTML = "";
  const needle = String(query || "").trim().toLowerCase();

  const nonEmpty = sessions.filter((s) => {
    if (!s.entries || s.entries.length === 0) return false;
    if (!needle) return true;
    const titleMatch = String(s.title || "").toLowerCase().includes(needle);
    const bodyMatch = s.entries.some((e) =>
      String(e.text || "").toLowerCase().includes(needle)
    );
    return titleMatch || bodyMatch;
  });

  if (nonEmpty.length === 0) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = needle
      ? "No matching transcripts found."
      : "No saved transcriptions yet. Tap the mic to start.";
    list.appendChild(empty);
    return;
  }

  for (const session of nonEmpty) {
    const item = document.createElement("div");
    item.className = "history-item";
    if (session.id === activeSessionId) {
      item.classList.add("active");
    }

    const main = document.createElement("div");
    main.className = "history-item-main";
    const title = document.createElement("div");
    title.className = "history-item-title";
    title.dir = "auto";
    title.textContent = session.title || "Transcription";

    const meta = document.createElement("div");
    meta.className = "history-item-meta";
    const words = session.entries.reduce((sum, e) => sum + countWords(e.text), 0);
    const count = session.entries.length;
    meta.textContent = `${count} take${count === 1 ? "" : "s"} · ${words} words · ${formatRelativeTime(
      session.updatedAt
    )}`;
    main.appendChild(title);
    main.appendChild(meta);

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "history-del-btn";
    delBtn.title = "Delete session";
    delBtn.setAttribute("aria-label", "Delete session");
    delBtn.innerHTML = "&times;";
    delBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      await deleteSessionById(session.id);
    });

    item.appendChild(main);
    item.appendChild(delBtn);

    item.addEventListener("click", async () => {
      if (isRecordingSession) return;
      stopAnyPlayback();
      editingEntryId = null;
      activeSessionId = session.id;
      await setActiveSessionId(session.id);
      renderSession();
      closeAllDrawers();
    });

    list.appendChild(item);
  }
}

function revokeClipUrls(entryIds) {
  for (const id of entryIds || []) {
    const url = clipUrlCache.get(id);
    if (url) {
      URL.revokeObjectURL(url);
      clipUrlCache.delete(id);
    }
  }
}

async function deleteSessionById(id) {
  const target = sessions.find((s) => s.id === id);
  if (target) {
    const entryIds = (target.entries || []).map((e) => e.id);
    revokeClipUrls(entryIds);
    deleteAudioClips(entryIds).catch(() => {});
  }
  sessions = sessions.filter((s) => s.id !== id);
  if (activeSessionId === id) {
    const next = sessions[0] || createSession(settings.language);
    if (!sessions.includes(next)) sessions.unshift(next);
    activeSessionId = next.id;
  }
  await saveSessions(sessions, activeSessionId);
  renderHistoryList(els.historySearchInput.value);
  renderSession();
}

async function startNewSession() {
  if (isRecordingSession) cancelTranscription();
  stopAnyPlayback();
  hideBanner();
  editingEntryId = null;

  const existing = getActiveSession();
  if (existing && existing.entries.length === 0) {
    els.textInput.focus();
    return;
  }

  const fresh = createSession(settings.language);
  sessions.unshift(fresh);
  activeSessionId = fresh.id;
  await saveSessions(sessions, activeSessionId);
  renderSession();
}

// --- Event Listeners ---
function wireEvents() {
  els.quickLangSelect.addEventListener("change", async () => {
    settings = await saveSettings({ language: els.quickLangSelect.value });
    if (isRecordingSession) {
      const langMeta = getLanguageMeta(settings.language);
      els.liveLangTag.textContent = langMeta.short;
      flashHint(`Language saved (${langMeta.short}) — applies on next recording`, 2400);
    }
  });

  els.newSessionBtn.addEventListener("click", startNewSession);
  els.settingsBtn.addEventListener("click", openSettingsDrawer);
  els.historyBtn.addEventListener("click", openHistoryDrawer);
  els.closeSettingsBtn.addEventListener("click", closeAllDrawers);
  els.closeHistoryBtn.addEventListener("click", closeAllDrawers);
  els.drawerBackdrop.addEventListener("click", closeAllDrawers);

  els.composerErrorClose.addEventListener("click", hideBanner);
  els.openMicSetupBtn.addEventListener("click", openPermissionsTab);
  els.settingsMicBtn.addEventListener("click", openPermissionsTab);

  // Session Export Toolbar
  els.copyAllBtn.addEventListener("click", async () => {
    const session = getActiveSession();
    const text = buildSessionTextExport(session);
    if (!text) return;
    const ok = await copyTextToClipboard(text);
    if (ok) {
      const prev = els.copyAllBtn.textContent;
      els.copyAllBtn.textContent = "Copied!";
      setTimeout(() => {
        els.copyAllBtn.textContent = prev;
      }, 1400);
    }
  });

  els.exportTxtBtn.addEventListener("click", () => {
    const session = getActiveSession();
    const text = buildSessionTextExport(session);
    if (!text) return;
    downloadTextFile(text, `${safeSlug(session?.title)}.txt`);
  });

  els.exportSrtBtn.addEventListener("click", () => {
    const session = getActiveSession();
    const srt = buildSessionSrtExport(session);
    if (!srt) return;
    downloadTextFile(srt, `${safeSlug(session?.title)}.srt`);
  });

  els.exportMdBtn.addEventListener("click", () => {
    const session = getActiveSession();
    const md = buildSessionMarkdownExport(session);
    if (!md) return;
    downloadTextFile(md, `${safeSlug(session?.title)}.md`, "text/markdown;charset=utf-8");
  });

  // Starter CTA & language quick-start chips
  els.heroRecordBtn.addEventListener("click", () => startTranscription());
  document.querySelectorAll("[data-start-lang]").forEach((chip) => {
    chip.addEventListener("click", async () => {
      const lang = chip.dataset.startLang;
      if (!lang) return;
      settings = await saveSettings({ language: lang });
      els.quickLangSelect.value = lang;
      startTranscription();
    });
  });

  // Manual Note Composer
  els.textInput.addEventListener("input", autoResizeTextarea);
  els.textInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const val = els.textInput.value.trim();
      if (val && !isRecordingSession) {
        els.textInput.value = "";
        autoResizeTextarea();
        addManualNote(val);
      }
    }
  });

  els.addNoteBtn.addEventListener("click", () => {
    const val = els.textInput.value.trim();
    if (val && !isRecordingSession) {
      els.textInput.value = "";
      autoResizeTextarea();
      addManualNote(val);
    }
  });

  // Voice Recording Controls
  els.recordBtn.addEventListener("click", () => startTranscription());
  els.recCancelBtn.addEventListener("click", cancelTranscription);
  els.recPauseBtn.addEventListener("click", togglePauseResumeRecording);
  els.recDoneBtn.addEventListener("click", finishTranscription);

  // Keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    if (e.altKey && (e.key === "r" || e.key === "R")) {
      e.preventDefault();
      if (isRecordingSession) {
        finishTranscription();
      } else {
        startTranscription();
      }
    } else if (e.altKey && (e.key === "p" || e.key === "P")) {
      if (isRecordingSession) {
        e.preventDefault();
        togglePauseResumeRecording();
      }
    } else if (e.key === "Escape") {
      if (isRecordingSession) {
        cancelTranscription();
      } else if (editingEntryId) {
        const session = getActiveSession();
        const entry = session?.entries.find((item) => item.id === editingEntryId);
        editingEntryId = null;
        if (entry) updateRenderedEntry(entry);
      } else if (
        !els.settingsDrawer.classList.contains("hidden") ||
        !els.historyDrawer.classList.contains("hidden")
      ) {
        closeAllDrawers();
      }
    }
  });

  // Settings Drawer
  els.settingsLanguage.addEventListener("change", refreshOnDevicePackStatus);
  els.settingsRecognitionMode.addEventListener("change", refreshOnDevicePackStatus);

  els.installPackBtn.addEventListener("click", async () => {
    const lang = els.settingsLanguage.value;
    els.installPackBtn.disabled = true;
    els.ondeviceStatusBadge.textContent = "Downloading pack…";
    try {
      await installOnDeviceLanguagePack(lang);
      await refreshOnDevicePackStatus();
    } catch (err) {
      els.ondeviceStatusBadge.textContent = err?.message || "Install failed";
      els.ondeviceStatusBadge.className = "mic-state-badge denied";
    } finally {
      els.installPackBtn.disabled = false;
    }
  });

  els.recordingTargetSegmented.addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (btn) setSegmentedActive(els.recordingTargetSegmented, btn.dataset.value);
  });

  els.themeSegmented.addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (btn) {
      setSegmentedActive(els.themeSegmented, btn.dataset.value);
      applyTheme(btn.dataset.value);
    }
  });

  els.saveSettingsBtn.addEventListener("click", async () => {
    settings = await saveSettings({
      language: els.settingsLanguage.value,
      recognitionMode: els.settingsRecognitionMode.value,
      recordingTarget: getSegmentedActive(els.recordingTargetSegmented, "new"),
      saveAudio: els.settingsSaveAudio.checked,
      autoCopy: els.settingsAutoCopy.checked,
      autoCapitalize: els.settingsAutoCapitalize.checked,
      autoRestart: els.settingsAutoRestart.checked,
      theme: getSegmentedActive(els.themeSegmented, "system"),
    });
    els.quickLangSelect.value = settings.language;
    applyTheme(settings.theme);
    renderWorkspaceVisibility();
    closeAllDrawers();
  });

  // History Search & Clear
  els.historySearchInput.addEventListener("input", () => {
    renderHistoryList(els.historySearchInput.value);
  });

  els.clearHistoryBtn.addEventListener("click", async () => {
    stopAnyPlayback();
    const allEntryIds = sessions.flatMap((s) => (s.entries || []).map((e) => e.id));
    revokeClipUrls(allEntryIds);
    deleteAudioClips(allEntryIds).catch(() => {});
    const fresh = createSession(settings.language);
    sessions = [fresh];
    activeSessionId = fresh.id;
    await saveSessions(sessions, activeSessionId);
    renderHistoryList();
    renderSession();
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
  populateLanguageSelects();

  const loaded = await loadSessions();
  sessions = loaded.sessions;
  activeSessionId = loaded.activeSessionId;

  if (sessions.length === 0) {
    const fresh = createSession(settings.language);
    sessions = [fresh];
    activeSessionId = fresh.id;
  } else if (!sessions.some((s) => s.id === activeSessionId)) {
    activeSessionId = sessions[0].id;
  }

  wireEvents();
  await refreshMicPermission();
  renderSession();
  updateComposerButtons();
}

init().catch((err) => {
  console.error("[Vox] Initialization failed:", err);
});
