/**
 * Deterministic verification, normalization, and page-metadata extraction helpers
 * for Visa-Sponsorship IT Job inspection.
 *
 * Pure ES module (no DOMParser or browser-only globals) so it runs identically
 * in Chrome's Side Panel and Node.js unit tests.
 */

export const MAX_JOB_AGE_DAYS = 15;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

// --- Date & 15-Day Freshness Verification ---

export function clampMaxDays(maxDays) {
  const n = Number(maxDays);
  if (!Number.isFinite(n) || n <= 0) return MAX_JOB_AGE_DAYS;
  return Math.min(MAX_JOB_AGE_DAYS, Math.max(1, Math.floor(n)));
}

/**
 * Parses timestamps, ISO dates, RFC dates, or relative phrases ("3 days ago", "2w ago").
 * Enforces strict freshness within maxDays (capped at 15 days).
 */
export function parseJobDate(raw, nowMs = Date.now(), maxDays = MAX_JOB_AGE_DAYS) {
  const safeMaxDays = clampMaxDays(maxDays);
  if (raw === null || raw === undefined || raw === "") return null;

  let postedMs = null;
  let precision = "exact";

  if (typeof raw === "number" && Number.isFinite(raw)) {
    postedMs = raw < 1e12 ? raw * 1000 : raw;
  } else if (raw instanceof Date) {
    postedMs = raw.getTime();
  } else {
    const str = String(raw).trim();
    if (!str || /^(unknown|n\/a|na|none|null|undefined|-)$/i.test(str)) {
      return null;
    }

    if (/^\d{10,13}$/.test(str)) {
      const num = Number(str);
      postedMs = str.length <= 10 ? num * 1000 : num;
    } else {
      const lower = str.toLowerCase();

      if (
        /\b(just now|moments? ago|today|a few (seconds|minutes) ago|less than an? hour ago)\b/.test(
          lower
        )
      ) {
        postedMs = nowMs;
        precision = "relative";
      } else if (/\byesterday\b/.test(lower)) {
        postedMs = nowMs - DAY_MS;
        precision = "relative";
      } else if (/\ban?\s+hour\s+ago\b/.test(lower)) {
        postedMs = nowMs - HOUR_MS;
        precision = "relative";
      } else if (/\ba\s+day\s+ago\b/.test(lower)) {
        postedMs = nowMs - DAY_MS;
        precision = "relative";
      } else if (/\ba\s+week\s+ago\b/.test(lower)) {
        postedMs = nowMs - 7 * DAY_MS;
        precision = "relative";
      } else if (/\ba\s+month\s+ago\b|\bmonth\b|\byear\b/i.test(lower)) {
        // Explicit "1 month ago" / "months ago" / "years ago" is always > 15 days
        return null;
      } else {
        const relMatch =
          /(?:^|\b)(?:posted\s+|reposted\s+|updated\s+)?(\d+)\s*(\+)?\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks|mo|mos|month|months|y|yr|yrs|year|years)\b(?:\s+ago)?/i.exec(
            lower
          );

        const isStandaloneShortUnit =
          /^(?:posted\s+|reposted\s+|updated\s+)?\d+\s*\+?\s*(?:m|h|d|w|mo|y)$/i.test(lower);
        const hasAgoOrFullWord =
          /\bago\b/i.test(lower) ||
          (relMatch && relMatch[3].length > 1) ||
          isStandaloneShortUnit;

        if (relMatch && hasAgoOrFullWord) {
          const qty = Number(relMatch[1]);
          const hasPlus = Boolean(relMatch[2]);
          const unit = relMatch[3].toLowerCase();
          precision = "relative";

          if (unit.startsWith("mo") || unit.startsWith("y")) {
            return null;
          }
          if (unit.startsWith("m")) {
            postedMs = nowMs - qty * 60_000;
          } else if (unit.startsWith("h")) {
            postedMs = nowMs - qty * HOUR_MS;
          } else if (unit.startsWith("d")) {
            if (hasPlus && qty >= safeMaxDays) return null;
            postedMs = nowMs - qty * DAY_MS;
          } else if (unit.startsWith("w")) {
            if (hasPlus && qty * 7 >= safeMaxDays) return null;
            postedMs = nowMs - qty * 7 * DAY_MS;
          }
        } else if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
          // Date-only YYYY-MM-DD: normalize to 12:00 UTC so calendar-day bounds work cleanly
          postedMs = Date.parse(`${str}T12:00:00.000Z`);
          precision = "day";
        } else {
          const parsed = Date.parse(str);
          if (Number.isFinite(parsed)) {
            postedMs = parsed;
            precision = str.length <= 14 ? "day" : "exact";
          }
        }
      }
    }
  }

  if (!Number.isFinite(postedMs)) return null;

  const maxFutureMs = nowMs + 36 * HOUR_MS;
  const cutoffMs = nowMs - safeMaxDays * DAY_MS;
  if (postedMs > maxFutureMs || postedMs < cutoffMs) {
    return null;
  }

  const ageMs = Math.max(0, nowMs - postedMs);
  const ageDays = Math.floor(ageMs / DAY_MS);

  return {
    postedAt: new Date(postedMs).toISOString(),
    postedMs,
    ageDays,
    precision,
    ageLabel: formatAgeDaysLabel(ageDays),
    displayDate: new Date(postedMs).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    }),
  };
}

export function formatAgeDaysLabel(ageDays) {
  if (!Number.isFinite(ageDays) || ageDays <= 0) return "Today";
  if (ageDays === 1) return "1d ago";
  return `${ageDays}d ago`;
}

export function isWithinMaxDays(postedAt, nowMs = Date.now(), maxDays = MAX_JOB_AGE_DAYS) {
  return Boolean(parseJobDate(postedAt, nowMs, maxDays));
}

// --- URL Normalization & Deduplication ---

const TRACKING_PARAMS = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "ref",
  "referrer",
  "source",
  "src",
  "gh_src",
  "lever-source",
  "ashby_jid",
  "trk",
  "trackingid",
  "lipi",
  "icid",
]);

export function canonicalizeJobUrl(rawUrl) {
  const input = String(rawUrl || "").trim();
  if (!input) return "";

  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return "";
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "";
  }

  const keysToDelete = [];
  for (const key of parsed.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (lower.startsWith("utm_") || TRACKING_PARAMS.has(lower)) {
      keysToDelete.push(key);
    }
  }
  for (const key of keysToDelete) {
    parsed.searchParams.delete(key);
  }

  parsed.hash = "";
  let normalized = parsed.toString();
  if (normalized.endsWith("/") && parsed.pathname !== "/") {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function buildTitleCompanyKey(title, company) {
  const norm = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  const c = norm(company);
  const t = norm(title);
  if (!c && !t) return "";
  return `${c}::${t}`;
}

export function buildJobCanonicalKey({ applyUrl, sourceUrl, title, company }) {
  const url = canonicalizeJobUrl(applyUrl) || canonicalizeJobUrl(sourceUrl);
  if (url) return `url:${url.toLowerCase()}`;
  const tc = buildTitleCompanyKey(title, company);
  return tc ? `tc:${tc}` : "";
}

export function makeStableJobId(canonicalKey) {
  let hash = 2166136261;
  const str = String(canonicalKey || Math.random());
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `job_${(hash >>> 0).toString(36)}`;
}

// --- IT Role Classification ---

const IT_TITLE_RULES = [
  {
    category: "AI / ML & Data",
    pattern:
      /\b(ai|ml|machine\s*learning|deep\s*learning|llm|nlp|computer\s*vision|data\s*(scientist|engineer|analyst|architect)|analytics\s*engineer|mlops)\b/i,
  },
  {
    category: "DevOps / Cloud / SRE",
    pattern:
      /\b(devops|sre|site\s*reliability|cloud|kubernetes|k8s|terraform|infrastructure|platform\s*engineer|sysadmin|system\s*administrator|network\s*engineer|linux)\b/i,
  },
  {
    category: "Cybersecurity",
    pattern:
      /\b(security|cybersecurity|appsec|infosec|devsecops|soc\s*analyst|penetration\s*test|pentest|iam\s*engineer)\b/i,
  },
  {
    category: "Frontend / Mobile / UI",
    pattern:
      /\b(frontend|front-end|react|angular|vue|next\.?js|typescript|ios|android|mobile|flutter|react\s*native|swift|kotlin|ui\/ux|ux\s*engineer)\b/i,
  },
  {
    category: "Backend / Full-Stack",
    pattern:
      /\b(software|backend|back-end|full[\s-]*stack|fullstack|web\s*developer|api\s*engineer|golang|python|java|node\.?js|rust|c\+\+|c#|dotnet|\.net|ruby|rails|php|laravel|scala|elixir|distributed\s*systems)\b/i,
  },
  {
    category: "QA / Testing",
    pattern:
      /\b(qa\b|quality\s*assurance|sdet|test\s*automation|automation\s*engineer)\b/i,
  },
  {
    category: "Product / Tech Architecture",
    pattern:
      /\b(solutions?\s*architect|enterprise\s*architect|technical\s*lead|tech\s*lead|engineering\s*manager|vp\s*of\s*engineering|cto|scrum\s*master|it\s*support|it\s*specialist|helpdesk|erp|sap|salesforce\s*developer|embedded|firmware|blockchain|web3|game\s*developer)\b/i,
  },
];

const IT_BODY_SIGNALS =
  /\b(javascript|typescript|python|golang|rust|java\b|kotlin|swift|react|node\.js|kubernetes|docker|aws|gcp|azure|terraform|postgresql|mongodb|redis|graphql|microservices|ci\/cd|git|linux|sql|api|sdk|software\s+engineering|computer\s+science)\b/i;

const NON_IT_TITLE_EXCLUSIONS =
  /\b(registered\s+nurse|nurse|nursing|physician|doctor|dentist|pharmacist|therapist|surgeon|medical\s+assistant|truck\s+driver|delivery\s+driver|cdl|warehouse|forklift|chef|cook|barista|waiter|waitress|housekeeper|cleaner|janitor|carpenter|plumber|welder|mechanic|construction|cashier|retail\s+associate|hairstylist|nanny|caregiver|flight\s+attendant)\b/i;

export function classifyItRole(title, description = "", tags = []) {
  const safeTitle = String(title || "").trim();
  const safeTags = Array.isArray(tags) ? tags.join(" ") : String(tags || "");
  const titleAndTags = `${safeTitle} ${safeTags}`;

  let matchedCategory = null;
  for (const rule of IT_TITLE_RULES) {
    if (rule.pattern.test(titleAndTags)) {
      matchedCategory = rule.category;
      break;
    }
  }

  if (NON_IT_TITLE_EXCLUSIONS.test(safeTitle) && !matchedCategory) {
    return {
      isIt: false,
      category: "Non-IT",
      reason: "Title indicates a non-IT occupation",
    };
  }

  if (matchedCategory) {
    return { isIt: true, category: matchedCategory };
  }

  if (
    /\b(engineer|developer|programmer|architect|analyst|consultant|specialist|administrator)\b/i.test(
      safeTitle
    ) &&
    IT_BODY_SIGNALS.test(`${safeTags} ${String(description || "").slice(0, 2500)}`)
  ) {
    return { isIt: true, category: "IT & Tech" };
  }

  return {
    isIt: false,
    category: "Unclear / Non-IT",
    reason: "Missing clear IT / software engineering signals",
  };
}

// --- Visa Sponsorship Verification ---

const NEGATIVE_VISA_PATTERNS = [
  /\bno\s+(?:work\s+)?visa\s+sponsorship\b/i,
  /\bno\s+(?:h-?1b|h1b)\s*(?:visa\s*)?(?:sponsorship|transfers?)?\b/i,
  /\bno\s+sponsorship(?:\s+(?:is\s+)?(?:available|offered|provided))?\b/i,
  /\b(?:unable|not\s+able|cannot|can't|won't|will\s+not|not\s+willing)\s+to\s+(?:offer\s+|provide\s+)?(?:visa\s+)?sponsor(?:ship)?\b/i,
  /\b(?:does|do|will|can|would|could)\s+not\s+(?:offer|provide|support\s+visa|sponsor)\s*(?:visa\s+)?(?:sponsorship|visas?)?\b/i,
  /\bwithout\s+(?:visa\s+)?sponsorship\b/i,
  /\bvisa\s+sponsorship\s+(?:is\s+)?not\s+(?:available|offered|provided|supported)\b/i,
  /\bsponsorship\s+(?:is\s+)?not\s+(?:available|offered|provided|supported)\b/i,
  /\bnot\s+eligible\s+for\s+(?:visa\s+)?sponsorship\b/i,
  /\bmust\s+(?:already\s+)?(?:have|hold|possess)\s+(?:a\s+)?(?:valid\s+)?(?:work\s+)?(?:visa|permit|authorization)\b/i,
  /\b(?:us|u\.s\.|uk|eu|canadian|australian)\s+citizens?\s+(?:and\s+permanent\s+residents?\s+)?only\b/i,
  /\bno\s+relocation\s+or\s+visa\b/i,
];

const POSITIVE_VISA_PATTERNS = [
  {
    label: "Visa Sponsorship",
    pattern:
      /\b(?:visa\s+sponsorship(?:\s+(?:is\s+)?(?:available|provided|offered|included|supported|yes))?|we\s+(?:can\s+|will\s+|do\s+)?(?:offer\s+|provide\s+)?sponsor\s+(?:work\s+)?visas?|sponsor(?:s|ing|ed)?\s+(?:work\s+)?visas?|sponsorship\s+(?:available|provided|offered|included|considered))\b/i,
  },
  {
    label: "EU Blue Card",
    pattern: /\b(?:eu\s+blue\s+card|blue\s+card\s+sponsorship)\b/i,
  },
  {
    label: "H-1B / US Visa",
    pattern:
      /\b(?:h-?1b|o-?1|eb-?[123]|tn\s+visa)\s*(?:visa\s*)?(?:sponsorship|sponsor|transfer|support)\b/i,
  },
  {
    label: "UK Skilled Worker",
    pattern: /\bskilled\s+worker\s+visa(?:\s+sponsorship)?\b/i,
  },
  {
    label: "Work Permit Support",
    pattern:
      /\bwork\s+(?:permit|visa)\s+(?:sponsorship|support|assistance|provided|covered)\b/i,
  },
  {
    label: "Visa & Relocation",
    pattern:
      /\b(?:relocation\s+(?:and|&|\+|with)\s+(?:full\s+)?visa|visa\s+(?:and|&|\+)\s+relocation|visa\s+support\s+(?:available|provided|included))\b/i,
  },
  {
    label: "Global Talent / Work Visa",
    pattern: /\b(?:global\s+talent\s+visa|tier\s*2\s*sponsorship|visa\s+assistance)\b/i,
  },
];

function extractSnippetAround(text, index, length = 150) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  const start = Math.max(0, index - 45);
  const end = Math.min(clean.length, start + length);
  let snippet = clean.slice(start, end).trim();
  if (start > 0) snippet = `…${snippet}`;
  if (end < clean.length) snippet = `${snippet}…`;
  return snippet;
}

export function analyzeVisaSponsorship(text, { explicitSponsoredFlag = false } = {}) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();

  // Check explicit disqualifiers first
  for (const neg of NEGATIVE_VISA_PATTERNS) {
    const m = neg.exec(clean);
    if (m) {
      return {
        status: "rejected",
        visaTypes: [],
        evidence: extractSnippetAround(clean, m.index),
        rejectReason: `Disqualifying clause found: "${m[0]}"`,
      };
    }
  }

  const visaTypes = [];
  let firstMatchIdx = -1;

  for (const rule of POSITIVE_VISA_PATTERNS) {
    const m = rule.pattern.exec(clean);
    if (m) {
      if (firstMatchIdx === -1) firstMatchIdx = m.index;
      if (!visaTypes.includes(rule.label)) {
        visaTypes.push(rule.label);
      }
    }
  }

  if (visaTypes.length > 0) {
    return {
      status: "confirmed",
      visaTypes,
      evidence: extractSnippetAround(clean, firstMatchIdx),
    };
  }

  if (explicitSponsoredFlag) {
    return {
      status: "confirmed",
      visaTypes: ["Visa Sponsorship"],
      evidence: "Platform metadata marks visa_sponsorship: true",
    };
  }

  return {
    status: "uncertain",
    visaTypes: [],
    evidence: "",
  };
}

// --- HTML / JSON-LD / ATS Feed Helpers ---

export function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

export function stripHtmlToText(html) {
  const withoutBlocks = String(html || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>/gi, "\n");
  const stripped = withoutBlocks.replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(stripped)
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function findJobPostingNodes(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) findJobPostingNodes(item, out);
    return out;
  }
  const typeVal = node["@type"];
  const isJobPosting =
    typeVal === "JobPosting" ||
    (Array.isArray(typeVal) && typeVal.includes("JobPosting"));
  if (isJobPosting) {
    out.push(node);
  }
  if (Array.isArray(node["@graph"])) {
    findJobPostingNodes(node["@graph"], out);
  }
  return out;
}

export function extractJobPostingJsonLd(html) {
  const postings = [];
  const regex =
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = regex.exec(String(html || ""))) !== null) {
    const rawJson = match[1].trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson);
      const nodes = findJobPostingNodes(parsed);
      for (const n of nodes) {
        const locNode = Array.isArray(n.jobLocation) ? n.jobLocation[0] : n.jobLocation;
        const addr = locNode?.address || {};
        const locationParts = [
          addr.addressLocality,
          addr.addressRegion,
          addr.addressCountry?.name || addr.addressCountry,
        ].filter(Boolean);

        postings.push({
          title: n.title || n.name || "",
          company: n.hiringOrganization?.name || "",
          datePosted: n.datePosted || "",
          validThrough: n.validThrough || "",
          location:
            locationParts.join(", ") ||
            (n.jobLocationType === "TELECOMMUTE" ? "Remote" : ""),
          country: addr.addressCountry?.name || addr.addressCountry || "",
          remoteType: n.jobLocationType === "TELECOMMUTE" ? "remote" : "unknown",
          description: stripHtmlToText(n.description || ""),
          url: n.url || "",
        });
      }
    } catch {
      // ignore malformed JSON-LD block
    }
  }
  return postings;
}

export function extractPageMetaDate(html) {
  const src = String(html || "");
  const patterns = [
    /"datePosted"\s*:\s*"([^"]+)"/i,
    /<meta[^>]+(?:property|name)=["'](?:article:published_time|article:modified_time|datePublished|date|pubdate)["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:article:published_time|article:modified_time|datePublished|date|pubdate)["']/i,
  ];
  for (const re of patterns) {
    const m = re.exec(src);
    if (m?.[1]) return m[1].trim();
  }
  return "";
}

export function detectAtsBoardApi(rawUrl) {
  const clean = canonicalizeJobUrl(rawUrl);
  if (!clean) return null;

  let url;
  try {
    url = new URL(clean);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split("/").filter(Boolean);

  if (
    (host === "boards.greenhouse.io" || host === "job-boards.greenhouse.io") &&
    segments[0]
  ) {
    const slug = segments[0];
    return {
      type: "greenhouse",
      slug,
      apiUrl: `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs?content=true`,
    };
  }

  if (host === "jobs.lever.co" && segments[0]) {
    const slug = segments[0];
    return {
      type: "lever",
      slug,
      apiUrl: `https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`,
    };
  }

  if (host === "jobs.ashbyhq.com" && segments[0]) {
    const slug = segments[0];
    return {
      type: "ashby",
      slug,
      apiUrl: `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}`,
    };
  }

  return null;
}

export function normalizeCustomSourceInput(rawInput, labelInput = "", kindHint = "auto") {
  const raw = String(rawInput || "").trim();
  if (!raw) return null;

  // Handle @handle social shortcuts (e.g. @VisaTechJobs -> https://x.com/VisaTechJobs)
  if (raw.startsWith("@") && !raw.includes("/")) {
    const handle = raw.slice(1).replace(/[^a-zA-Z0-9_]/g, "");
    if (!handle) return null;
    return {
      id: `custom_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name: labelInput.trim() || `@${handle} (X)`,
      url: `https://x.com/${handle}`,
      handle: `@${handle}`,
      kind: "social",
      enabled: true,
    };
  }

  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const canonical = canonicalizeJobUrl(withScheme);
  if (!canonical) return null;

  const urlObj = new URL(canonical);
  const host = urlObj.hostname.toLowerCase();
  let kind = kindHint;
  if (kind === "auto") {
    if (
      /(x\.com|twitter\.com|linkedin\.com|reddit\.com|mastodon|fosstodon|threads\.net|bsky\.app|t\.me)/i.test(
        host
      )
    ) {
      kind = "social";
    } else if (detectAtsBoardApi(canonical)) {
      kind = "ats";
    } else {
      kind = "website";
    }
  }

  const pathPart = urlObj.pathname && urlObj.pathname !== "/" ? urlObj.pathname : "";
  const defaultLabel = `${host.replace(/^www\./, "")}${pathPart.slice(0, 22)}`;

  return {
    id: `custom_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: labelInput.trim() || defaultLabel,
    url: canonical,
    kind,
    enabled: true,
  };
}
