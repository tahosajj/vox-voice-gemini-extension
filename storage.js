/**
 * Persistent storage helpers for Vox.
 * - Settings & conversation metadata/messages live in chrome.storage.local
 * - Recorded audio Blobs live in IndexedDB so clips replay cleanly across sessions
 */

export const DEFAULT_SYSTEM_INSTRUCTION =
  "You are Vox, a helpful, concise, conversational AI assistant in Chrome's Side Panel. The user may speak to you via audio voice clips or type text messages. Respond naturally and directly to what they ask or say—do not describe or narrate the audio clip unless asked.";

export const DEFAULT_SETTINGS = {
  apiKey: "",
  model: "gemini-helium",
  thinkingDepth: "fast", // "fast" | "balanced" | "deep"
  autoTranscribe: true,
  readAloud: "off", // "off" | "browser" | "gemini"
  ttsVoice: "Kore",
  theme: "system", // "system" | "light" | "dark"
  systemInstruction: DEFAULT_SYSTEM_INSTRUCTION,
};

const SETTINGS_KEY = "vox_settings";
const CONVERSATIONS_KEY = "vox_conversations";
const ACTIVE_CONV_KEY = "vox_active_conversation_id";
const MAX_CONVERSATIONS = 40;

const DB_NAME = "vox_audio_db";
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

export async function saveAudioClip(messageId, blob) {
  if (!messageId || !blob) return;
  const db = await openAudioDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CLIP_STORE, "readwrite");
    tx.objectStore(CLIP_STORE).put(blob, messageId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getAudioClip(messageId) {
  if (!messageId) return null;
  const db = await openAudioDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CLIP_STORE, "readonly");
    const req = tx.objectStore(CLIP_STORE).get(messageId);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteAudioClips(messageIds) {
  if (!Array.isArray(messageIds) || messageIds.length === 0) return;
  const db = await openAudioDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CLIP_STORE, "readwrite");
    const store = tx.objectStore(CLIP_STORE);
    for (const id of messageIds) {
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

export async function loadConversations() {
  const data = await chrome.storage.local.get([CONVERSATIONS_KEY, ACTIVE_CONV_KEY]);
  const conversations = Array.isArray(data[CONVERSATIONS_KEY])
    ? data[CONVERSATIONS_KEY]
    : [];
  return {
    conversations,
    activeConversationId: data[ACTIVE_CONV_KEY] || null,
  };
}

export async function saveConversations(conversations, activeConversationId) {
  const sorted = [...conversations]
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  const kept = sorted.slice(0, MAX_CONVERSATIONS);
  const dropped = sorted.slice(MAX_CONVERSATIONS);

  if (dropped.length > 0) {
    const droppedMessageIds = dropped.flatMap((c) =>
      (c.messages || []).map((m) => m.id)
    );
    deleteAudioClips(droppedMessageIds).catch(() => {});
  }

  await chrome.storage.local.set({
    [CONVERSATIONS_KEY]: kept,
    [ACTIVE_CONV_KEY]: activeConversationId || null,
  });
  return kept;
}

export async function setActiveConversationId(activeConversationId) {
  await chrome.storage.local.set({
    [ACTIVE_CONV_KEY]: activeConversationId || null,
  });
}

export function createConversation(model = "gemini-helium") {
  const now = Date.now();
  return {
    id: `conv_${now}_${Math.random().toString(36).slice(2, 8)}`,
    title: "New conversation",
    model,
    lastInteractionId: null,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
}
