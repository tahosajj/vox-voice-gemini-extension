/**
 * Persistent local storage helpers for Vox Voice Transcriber.
 * - Settings & transcription sessions live in chrome.storage.local
 * - Optional recorded WAV audio clips live in IndexedDB for replay & download
 */

export const DEFAULT_SETTINGS = {
  language: "en-US",
  recognitionMode: "auto", // "auto" | "on-device"
  saveAudio: true,
  autoCopy: false,
  autoCapitalize: true,
  autoRestart: true,
  recordingTarget: "new", // "new" | "append"
  theme: "system", // "system" | "light" | "dark"
};

const SETTINGS_KEY = "vox_transcriber_settings";
const SESSIONS_KEY = "vox_transcriber_sessions";
const ACTIVE_SESSION_KEY = "vox_transcriber_active_session_id";
const MAX_SESSIONS = 60;

const DB_NAME = "vox_transcriber_audio_db";
const DB_VERSION = 1;
const CLIP_STORE = "clips";

let dbPromise = null;

function openAudioDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(CLIP_STORE)) {
        db.createObjectStore(CLIP_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}

export async function saveAudioClip(entryId, blob) {
  if (!entryId || !blob) return;
  const db = await openAudioDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CLIP_STORE, "readwrite");
    tx.objectStore(CLIP_STORE).put(blob, entryId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getAudioClip(entryId) {
  if (!entryId) return null;
  const db = await openAudioDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CLIP_STORE, "readonly");
    const req = tx.objectStore(CLIP_STORE).get(entryId);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteAudioClips(entryIds) {
  if (!Array.isArray(entryIds) || entryIds.length === 0) return;
  const db = await openAudioDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CLIP_STORE, "readwrite");
    const store = tx.objectStore(CLIP_STORE);
    for (const id of entryIds) {
      if (id) store.delete(id);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadSettings() {
  const data = await chrome.storage.local.get(SETTINGS_KEY);
  return {
    ...DEFAULT_SETTINGS,
    ...(data[SETTINGS_KEY] || {}),
  };
}

export async function saveSettings(partial) {
  const current = await loadSettings();
  const next = { ...current, ...partial };
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

export async function loadSessions() {
  const data = await chrome.storage.local.get([SESSIONS_KEY, ACTIVE_SESSION_KEY]);
  const sessions = Array.isArray(data[SESSIONS_KEY]) ? data[SESSIONS_KEY] : [];
  return {
    sessions,
    activeSessionId: data[ACTIVE_SESSION_KEY] || null,
  };
}

export async function saveSessions(sessions, activeSessionId) {
  const sorted = [...sessions].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  const kept = sorted.slice(0, MAX_SESSIONS);
  const dropped = sorted.slice(MAX_SESSIONS);

  if (dropped.length > 0) {
    const droppedEntryIds = dropped.flatMap((s) =>
      (s.entries || []).map((e) => e.id)
    );
    deleteAudioClips(droppedEntryIds).catch(() => {});
  }

  await chrome.storage.local.set({
    [SESSIONS_KEY]: kept,
    [ACTIVE_SESSION_KEY]: activeSessionId || null,
  });
  return kept;
}

export async function setActiveSessionId(activeSessionId) {
  await chrome.storage.local.set({
    [ACTIVE_SESSION_KEY]: activeSessionId || null,
  });
}

export function createSession(language = "en-US") {
  const now = Date.now();
  return {
    id: `ses_${now}_${Math.random().toString(36).slice(2, 8)}`,
    title: "New transcription",
    language,
    createdAt: now,
    updatedAt: now,
    entries: [],
  };
}
