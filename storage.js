/**
 * Persistent storage helpers for Vox.
 * - Settings & conversation metadata/messages live in chrome.storage.local
 * - Recorded audio Blobs live in IndexedDB so clips replay cleanly across sessions
 */

export const DEFAULT_SYSTEM_INSTRUCTION =
  "You are Vox, a helpful, concise, conversational AI assistant in Chrome's Side Panel. The user may speak to you via audio voice clips or type text messages. Respond naturally and directly to what they ask or say—do not describe or narrate the audio clip unless asked. When the user asks to find or view IT visa sponsorship jobs, use the job inspection tools to search across platforms, websites, and social accounts for IT roles with confirmed visa sponsorship posted within the last 15 days.";

export const DEFAULT_SETTINGS = {
  apiKey: "",
  model: "gemini-helium",
  thinkingDepth: "fast", // "fast" | "balanced" | "deep"
  autoTranscribe: true,
  readAloud: "off", // "off" | "browser" | "gemini"
  ttsVoice: "Kore",
  theme: "system", // "system" | "light" | "dark"
  enableJobTools: true,
  systemInstruction: DEFAULT_SYSTEM_INSTRUCTION,
};

const SETTINGS_KEY = "vox_settings";
const CONVERSATIONS_KEY = "vox_conversations";
const ACTIVE_CONV_KEY = "vox_active_conversation_id";
const MAX_CONVERSATIONS = 40;

const VISA_JOBS_KEY = "vox_visa_jobs";
const VISA_CUSTOM_SOURCES_KEY = "vox_visa_custom_sources";
const VISA_SEARCH_PREFS_KEY = "vox_visa_search_prefs";
const VISA_SCAN_META_KEY = "vox_visa_scan_meta";
const MAX_STORED_VISA_JOBS = 250;
export const MAX_JOB_AGE_DAYS = 15;

export const DEFAULT_JOB_SOURCES = [
  {
    id: "arbeitnow",
    name: "Arbeitnow",
    category: "api",
    categoryLabel: "Live Job APIs",
    description: "European & global tech jobs with native visa_sponsorship flag",
    url: "https://www.arbeitnow.com/api/job-board-api",
    defaultEnabled: true,
  },
  {
    id: "remoteok",
    name: "RemoteOK",
    category: "api",
    categoryLabel: "Live Job APIs",
    description: "Live remote tech & engineering feed",
    url: "https://remoteok.com/api",
    defaultEnabled: true,
  },
  {
    id: "remotive",
    name: "Remotive",
    category: "api",
    categoryLabel: "Live Job APIs",
    description: "Software development & IT remote jobs feed",
    url: "https://remotive.com/api/remote-jobs?category=software-dev&limit=100",
    defaultEnabled: true,
  },
  {
    id: "himalayas",
    name: "Himalayas",
    category: "api",
    categoryLabel: "Live Job APIs",
    description: "Tech jobs JSON feed with relocation/visa details",
    url: "https://himalayas.app/jobs/api?limit=50",
    defaultEnabled: true,
  },
  {
    id: "jobicy",
    name: "Jobicy Dev",
    category: "api",
    categoryLabel: "Live Job APIs",
    description: "Developer & IT jobs JSON feed",
    url: "https://jobicy.com/api/v2/remote-jobs?count=50&industry=dev",
    defaultEnabled: true,
  },
  {
    id: "hackernews",
    name: "Hacker News Hiring",
    category: "social",
    categoryLabel: "Social & Communities",
    description: "Real-time YC Hacker News Who is Hiring & startup visa threads",
    url: "https://hn.algolia.com",
    defaultEnabled: true,
  },
  {
    id: "reddit",
    name: "Reddit Tech Hiring",
    category: "social",
    categoryLabel: "Social & Communities",
    description: "r/forhire, r/IWantOutJobs, r/cscareerquestionsEU, r/TechJobs",
    url: "https://www.reddit.com",
    defaultEnabled: true,
  },
  {
    id: "visa_boards",
    name: "Visa Job Portals",
    category: "portal",
    categoryLabel: "Web & Job Portals",
    description: "Relocate.me, VisaSponsor.jobs, Landing.jobs, VanHack, EuroTechJobs",
    defaultEnabled: true,
  },
  {
    id: "mainstream_portals",
    name: "Global Job Boards",
    category: "portal",
    categoryLabel: "Web & Job Portals",
    description: "LinkedIn Jobs, Indeed, Glassdoor, Wellfound",
    defaultEnabled: true,
  },
  {
    id: "ats_boards",
    name: "Company ATS Boards",
    category: "ats",
    categoryLabel: "Company Career Portals",
    description: "Greenhouse, Lever, Ashby, Workable, SmartRecruiters",
    defaultEnabled: true,
  },
  {
    id: "social_x",
    name: "X / Twitter Hiring",
    category: "social",
    categoryLabel: "Social & Communities",
    description: "Tech recruiter accounts & #visasponsorship #h1b #techjobs posts",
    defaultEnabled: true,
  },
  {
    id: "social_linkedin",
    name: "LinkedIn Hiring Posts",
    category: "social",
    categoryLabel: "Social & Communities",
    description: "Public recruiter & engineering manager sponsorship announcements",
    defaultEnabled: true,
  },
  {
    id: "social_dev",
    name: "Dev.to & Mastodon",
    category: "social",
    categoryLabel: "Social & Communities",
    description: "Developer community boards, Mastodon #hiring & GitHub jobs",
    defaultEnabled: true,
  },
];

export const DEFAULT_VISA_SEARCH_PREFS = {
  roleQuery: "",
  country: "",
  remoteOnly: false,
  maxAgeDays: MAX_JOB_AGE_DAYS,
  enabledSourceIds: DEFAULT_JOB_SOURCES.filter((s) => s.defaultEnabled).map((s) => s.id),
};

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

// --- Visa Sponsorship IT Jobs Persistence ---

export function clampMaxAgeDays(days) {
  const n = Number(days);
  if (!Number.isFinite(n) || n <= 0) return MAX_JOB_AGE_DAYS;
  return Math.min(MAX_JOB_AGE_DAYS, Math.max(1, Math.floor(n)));
}

export function pruneExpiredJobs(jobs, nowMs = Date.now(), maxDays = MAX_JOB_AGE_DAYS) {
  const safeDays = clampMaxAgeDays(maxDays);
  const cutoffMs = nowMs - safeDays * 24 * 60 * 60 * 1000;
  const maxFutureMs = nowMs + 36 * 60 * 60 * 1000;

  const active = [];
  let prunedCount = 0;

  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (!job || !job.postedAt) {
      prunedCount++;
      continue;
    }
    const postedMs = Date.parse(job.postedAt);
    if (!Number.isFinite(postedMs) || postedMs < cutoffMs || postedMs > maxFutureMs) {
      prunedCount++;
      continue;
    }
    active.push(job);
  }

  active.sort((a, b) => Date.parse(b.postedAt) - Date.parse(a.postedAt));
  return { active, prunedCount };
}

export function mergeJobsList(existingJobs, incomingJobs, nowMs = Date.now(), maxDays = MAX_JOB_AGE_DAYS) {
  const { active: cleanExisting } = pruneExpiredJobs(existingJobs, nowMs, maxDays);
  const { active: cleanIncoming } = pruneExpiredJobs(incomingJobs, nowMs, maxDays);

  const byKey = new Map();
  for (const job of cleanExisting) {
    const key = job.canonicalKey || job.id;
    if (key) byKey.set(key, job);
  }

  const newlyAdded = [];

  for (const job of cleanIncoming) {
    const key = job.canonicalKey || job.id;
    if (!key) continue;

    const prev = byKey.get(key);
    if (prev) {
      const merged = {
        ...prev,
        ...job,
        id: prev.id || job.id,
        bookmarked: Boolean(prev.bookmarked || job.bookmarked),
        applied: Boolean(prev.applied || job.applied),
        discoveredAt: prev.discoveredAt || job.discoveredAt || nowMs,
      };
      byKey.set(key, merged);
    } else {
      const added = {
        ...job,
        bookmarked: Boolean(job.bookmarked),
        applied: Boolean(job.applied),
        discoveredAt: job.discoveredAt || nowMs,
      };
      byKey.set(key, added);
      newlyAdded.push(added);
    }
  }

  const mergedAll = Array.from(byKey.values())
    .sort((a, b) => Date.parse(b.postedAt) - Date.parse(a.postedAt))
    .slice(0, MAX_STORED_VISA_JOBS);

  return {
    jobs: mergedAll,
    newlyAdded,
  };
}

export async function loadVisaJobsState() {
  const data = await chrome.storage.local.get([
    VISA_JOBS_KEY,
    VISA_CUSTOM_SOURCES_KEY,
    VISA_SEARCH_PREFS_KEY,
    VISA_SCAN_META_KEY,
  ]);

  const rawJobs = Array.isArray(data[VISA_JOBS_KEY]) ? data[VISA_JOBS_KEY] : [];
  const { active: jobs, prunedCount } = pruneExpiredJobs(rawJobs, Date.now(), MAX_JOB_AGE_DAYS);

  if (prunedCount > 0) {
    await chrome.storage.local.set({ [VISA_JOBS_KEY]: jobs });
  }

  const rawPrefs = data[VISA_SEARCH_PREFS_KEY] || {};
  const searchPrefs = {
    ...DEFAULT_VISA_SEARCH_PREFS,
    ...rawPrefs,
    maxAgeDays: clampMaxAgeDays(rawPrefs.maxAgeDays ?? MAX_JOB_AGE_DAYS),
    enabledSourceIds: Array.isArray(rawPrefs.enabledSourceIds)
      ? rawPrefs.enabledSourceIds
      : [...DEFAULT_VISA_SEARCH_PREFS.enabledSourceIds],
  };

  const customSources = Array.isArray(data[VISA_CUSTOM_SOURCES_KEY])
    ? data[VISA_CUSTOM_SOURCES_KEY]
    : [];

  const lastScanMeta = data[VISA_SCAN_META_KEY] || null;

  return {
    jobs,
    prunedCount,
    customSources,
    searchPrefs,
    lastScanMeta,
  };
}

export async function saveVisaSearchPrefs(partial) {
  const state = await loadVisaJobsState();
  const next = {
    ...state.searchPrefs,
    ...partial,
    maxAgeDays: clampMaxAgeDays(partial.maxAgeDays ?? state.searchPrefs.maxAgeDays),
  };
  await chrome.storage.local.set({ [VISA_SEARCH_PREFS_KEY]: next });
  return next;
}

export async function saveVisaScanMeta(meta) {
  await chrome.storage.local.set({ [VISA_SCAN_META_KEY]: meta || null });
  return meta;
}

export async function mergeVerifiedJobs(incomingJobs, maxDays = MAX_JOB_AGE_DAYS) {
  const data = await chrome.storage.local.get(VISA_JOBS_KEY);
  const existing = Array.isArray(data[VISA_JOBS_KEY]) ? data[VISA_JOBS_KEY] : [];
  const { jobs, newlyAdded } = mergeJobsList(existing, incomingJobs, Date.now(), maxDays);
  await chrome.storage.local.set({ [VISA_JOBS_KEY]: jobs });
  return { jobs, newlyAdded };
}

export async function updateVisaJobStatus(jobId, patch) {
  const data = await chrome.storage.local.get(VISA_JOBS_KEY);
  const existing = Array.isArray(data[VISA_JOBS_KEY]) ? data[VISA_JOBS_KEY] : [];
  const next = existing.map((j) => (j.id === jobId ? { ...j, ...patch } : j));
  const { active } = pruneExpiredJobs(next, Date.now(), MAX_JOB_AGE_DAYS);
  await chrome.storage.local.set({ [VISA_JOBS_KEY]: active });
  return active;
}

export async function deleteVisaJob(jobId) {
  const data = await chrome.storage.local.get(VISA_JOBS_KEY);
  const existing = Array.isArray(data[VISA_JOBS_KEY]) ? data[VISA_JOBS_KEY] : [];
  const next = existing.filter((j) => j.id !== jobId);
  await chrome.storage.local.set({ [VISA_JOBS_KEY]: next });
  return next;
}

export async function clearVisaJobs() {
  await chrome.storage.local.set({ [VISA_JOBS_KEY]: [] });
  return [];
}

export async function saveCustomJobSources(customSources) {
  const clean = Array.isArray(customSources) ? customSources : [];
  await chrome.storage.local.set({ [VISA_CUSTOM_SOURCES_KEY]: clean });
  return clean;
}

