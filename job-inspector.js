/**
 * Autonomous multi-platform Visa-Sponsorship IT Job Inspector for Vox.
 *
 * Combines:
 * 1. Direct live API / feed adapters (Arbeitnow, RemoteOK, Remotive, Himalayas, Jobicy, Hacker News, Reddit)
 * 2. Official ATS board JSON adapters (Greenhouse, Lever, Ashby) for discovered & custom URLs
 * 3. Gemini Interactions API grounded search + URL inspection across job portals, ATS boards & social accounts
 * 4. Live destination HTML / JSON-LD re-verification & strict <= 15-day / IT / Visa Sponsorship gatekeeping
 * 5. Active Chrome tab DOM inspection (for logged-in LinkedIn / X / job portals)
 */

import {
  DEFAULT_JOB_SOURCES,
  MAX_JOB_AGE_DAYS,
  clampMaxAgeDays,
  mergeVerifiedJobs,
  saveVisaScanMeta,
} from "./storage.js";
import {
  runGroundedSearchInteraction,
  runStructuredJsonInteraction,
} from "./gemini-client.js";
import {
  analyzeVisaSponsorship,
  buildJobCanonicalKey,
  buildTitleCompanyKey,
  canonicalizeJobUrl,
  classifyItRole,
  detectAtsBoardApi,
  extractJobPostingJsonLd,
  extractPageMetaDate,
  makeStableJobId,
  parseJobDate,
  stripHtmlToText,
} from "./job-verifier.js";

const VERIFY_BATCH_SCHEMA = {
  type: "object",
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        properties: {
          candidateIndex: { type: "integer" },
          isItRole: { type: "boolean" },
          offersVisaSponsorship: { type: "boolean" },
          itCategory: { type: "string" },
          title: { type: "string" },
          company: { type: "string" },
          country: { type: "string" },
          remoteType: { type: "string", enum: ["remote", "hybrid", "onsite", "unknown"] },
          visaTypes: { type: "array", items: { type: "string" } },
          visaEvidence: { type: "string" },
          summary: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: [
          "candidateIndex",
          "isItRole",
          "offersVisaSponsorship",
          "visaEvidence",
          "summary",
        ],
      },
    },
  },
  required: ["results"],
};

const DISCOVERED_JOBS_SCHEMA = {
  type: "object",
  properties: {
    jobs: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          company: { type: "string" },
          location: { type: "string" },
          country: { type: "string" },
          remoteType: { type: "string", enum: ["remote", "hybrid", "onsite", "unknown"] },
          itCategory: { type: "string" },
          visaTypes: { type: "array", items: { type: "string" } },
          visaEvidence: { type: "string" },
          postedDate: { type: "string" },
          applyUrl: { type: "string" },
          sourceUrl: { type: "string" },
          sourcePlatform: { type: "string" },
          salary: { type: "string" },
          summary: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: [
          "title",
          "company",
          "visaEvidence",
          "postedDate",
          "applyUrl",
          "sourcePlatform",
          "summary",
        ],
      },
    },
  },
  required: ["jobs"],
};

function combineAbortSignals(parentSignal, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Request timed out")), timeoutMs);

  const onParentAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      clearTimeout(timer);
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (parentSignal) {
        parentSignal.removeEventListener("abort", onParentAbort);
      }
    },
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000, parentSignal = null) {
  const { signal, cleanup } = combineAbortSignals(parentSignal, timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal,
    });
  } finally {
    cleanup();
  }
}

function matchesUserFilters(candidate, filters) {
  const roleQuery = String(filters.roleQuery || "").trim().toLowerCase();
  const countryFilter = String(filters.country || "").trim().toLowerCase();

  if (filters.remoteOnly) {
    const rt = String(candidate.remoteType || "").toLowerCase();
    const loc = String(candidate.location || "").toLowerCase();
    if (rt !== "remote" && !/\bremote\b/i.test(loc)) {
      return false;
    }
  }

  if (countryFilter && countryFilter !== "all" && countryFilter !== "global") {
    const haystack = `${candidate.country || ""} ${candidate.location || ""} ${candidate.rawText || ""} ${candidate.summary || ""}`.toLowerCase();
    if (countryFilter === "eu" || countryFilter === "europe") {
      if (
        !/\b(europe|eu\b|eu blue card|germany|berlin|munich|netherlands|amsterdam|france|paris|spain|madrid|barcelona|ireland|dublin|sweden|stockholm|portugal|lisbon|poland|austria|vienna|denmark|finland|belgium|switzerland|zurich|estonia|czech)\b/i.test(
          haystack
        )
      ) {
        return false;
      }
    } else if (countryFilter === "uk") {
      if (!/\b(uk\b|u\.k\.|united kingdom|london|manchester|edinburgh|england|scotland|skilled worker)\b/i.test(haystack)) {
        return false;
      }
    } else if (countryFilter === "usa") {
      if (!/\b(usa|u\.s\.|united states|san francisco|new york|seattle|austin|boston|california|h-?1b|h1b)\b/i.test(haystack)) {
        return false;
      }
    } else if (!haystack.includes(countryFilter)) {
      return false;
    }
  }

  if (roleQuery) {
    const terms = roleQuery.split(/[\s,/|]+/).filter((t) => t.length >= 2);
    const haystack = `${candidate.title || ""} ${candidate.itCategory || ""} ${(candidate.tags || []).join(" ")} ${candidate.rawText || ""} ${candidate.summary || ""}`.toLowerCase();
    if (terms.length > 0 && !terms.some((t) => haystack.includes(t))) {
      return false;
    }
  }

  return true;
}

function finalizeVerifiedJob(raw, nowMs, maxDays) {
  const dateInfo = parseJobDate(raw.postedAt || raw.postedDate, nowMs, maxDays);
  if (!dateInfo) return { rejected: "age_or_date" };

  const itCheck = classifyItRole(raw.title, `${raw.summary || ""} ${raw.rawText || ""}`, raw.tags);
  if (!itCheck.isIt && !raw.aiConfirmedIt) {
    return { rejected: "non_it" };
  }

  const hasSubstantiveEvidence = String(raw.visaEvidence || "").trim().length >= 8;
  const visaText = `${raw.visaEvidence || ""} ${raw.rawText || ""} ${raw.summary || ""}`;
  const visaCheck = analyzeVisaSponsorship(visaText, {
    explicitSponsoredFlag: Boolean(
      raw.explicitSponsoredFlag || (raw.aiConfirmedVisa && hasSubstantiveEvidence)
    ),
  });

  if (visaCheck.status === "rejected" || visaCheck.status === "uncertain") {
    return { rejected: "no_visa" };
  }

  const applyUrl = canonicalizeJobUrl(raw.applyUrl) || canonicalizeJobUrl(raw.sourceUrl);
  const sourceUrl = canonicalizeJobUrl(raw.sourceUrl) || applyUrl;
  if (!applyUrl) return { rejected: "missing_url" };

  const title = String(raw.title || "").trim();
  const company = String(raw.company || "Company").trim();
  if (!title) return { rejected: "missing_title" };

  const canonicalKey = buildJobCanonicalKey({ applyUrl, sourceUrl, title, company });
  const titleCompanyKey = buildTitleCompanyKey(title, company);

  return {
    job: {
      id: makeStableJobId(canonicalKey),
      canonicalKey,
      titleCompanyKey,
      title,
      company,
      location: String(raw.location || raw.country || "Not specified").trim(),
      country: String(raw.country || "").trim(),
      remoteType: raw.remoteType || "unknown",
      itCategory: raw.itCategory || itCheck.category || "IT & Software",
      visaTypes:
        Array.isArray(raw.visaTypes) && raw.visaTypes.length > 0
          ? raw.visaTypes.slice(0, 4)
          : visaCheck.visaTypes,
      visaEvidence: String(raw.visaEvidence || visaCheck.evidence || "").trim().slice(0, 260),
      postedAt: dateInfo.postedAt,
      postedDateDisplay: dateInfo.displayDate,
      datePrecision: dateInfo.precision,
      sourceId: raw.sourceId || "web",
      sourceName: raw.sourceName || raw.sourcePlatform || "Web",
      sourceCategory: raw.sourceCategory || "portal",
      applyUrl,
      sourceUrl,
      salary: String(raw.salary || "").trim(),
      summary: String(raw.summary || "").trim().slice(0, 260),
      tags: Array.isArray(raw.tags) ? raw.tags.slice(0, 6) : [],
      verifiedBy: raw.verifiedBy || "rules",
      discoveredAt: nowMs,
    },
  };
}

// --- Direct Public Feed & API Scrapers ---

async function fetchArbeitnowCandidates({ nowMs, maxDays, filters, signal }) {
  const candidates = [];
  const seenUrls = new Set();
  let scanned = 0;

  for (let page = 1; page <= 3; page++) {
    const res = await fetchWithTimeout(
      `https://www.arbeitnow.com/api/job-board-api?page=${page}`,
      { headers: { Accept: "application/json" } },
      10000,
      signal
    );
    if (!res.ok) throw new Error(`Arbeitnow HTTP ${res.status}`);
    const data = await res.json();
    const list = Array.isArray(data?.data) ? data.data : [];
    if (list.length === 0) break;

    let anyFreshOnPage = false;
    for (const item of list) {
      if (item?.url && seenUrls.has(item.url)) continue;
      if (item?.url) seenUrls.add(item.url);
      scanned++;
      const dateInfo = parseJobDate(item.created_at, nowMs, maxDays);
      if (!dateInfo) continue;
      anyFreshOnPage = true;

      const plainDesc = stripHtmlToText(item.description || "");
      const itCheck = classifyItRole(item.title, plainDesc, item.tags);
      if (!itCheck.isIt) continue;

      const explicitFlag =
        item.visa_sponsorship === true ||
        (Array.isArray(item.tags) &&
          item.tags.some((t) => /visa/i.test(String(t))));
      const visaCheck = analyzeVisaSponsorship(plainDesc, {
        explicitSponsoredFlag: explicitFlag,
      });
      if (visaCheck.status !== "confirmed") continue;

      const cand = {
        title: item.title,
        company: item.company_name,
        location: item.location || (item.remote ? "Remote (Europe)" : "Europe"),
        country: /germany|berlin|munich|hamburg|frankfurt/i.test(item.location || "")
          ? "Germany"
          : "",
        remoteType: item.remote ? "remote" : "onsite",
        itCategory: itCheck.category,
        visaTypes: visaCheck.visaTypes,
        visaEvidence: visaCheck.evidence,
        explicitSponsoredFlag: explicitFlag,
        postedAt: dateInfo.postedAt,
        applyUrl: item.url,
        sourceUrl: item.url,
        sourceId: "arbeitnow",
        sourceName: "Arbeitnow",
        sourceCategory: "api",
        tags: Array.isArray(item.tags) ? item.tags.slice(0, 6) : [],
        rawText: plainDesc.slice(0, 2200),
        summary: plainDesc.slice(0, 220),
        verifiedBy: "api+rules",
      };

      if (matchesUserFilters(cand, filters)) {
        candidates.push(cand);
      }
    }

    if (!anyFreshOnPage) break;
  }

  return { scanned, candidates };
}

async function fetchRemoteOkCandidates({ nowMs, maxDays, filters, signal }) {
  const res = await fetchWithTimeout(
    "https://remoteok.com/api",
    { headers: { Accept: "application/json" } },
    10000,
    signal
  );
  if (!res.ok) throw new Error(`RemoteOK HTTP ${res.status}`);
  const raw = await res.json();
  const list = Array.isArray(raw) ? raw.slice(1) : [];

  let scanned = 0;
  const candidates = [];

  for (const item of list.slice(0, 120)) {
    scanned++;
    const dateInfo = parseJobDate(item.date || item.epoch, nowMs, maxDays);
    if (!dateInfo) continue;

    const plainDesc = stripHtmlToText(item.description || "");
    const itCheck = classifyItRole(item.position || item.title, plainDesc, item.tags);
    if (!itCheck.isIt) continue;

    const visaCheck = analyzeVisaSponsorship(`${item.position || ""} ${plainDesc}`);
    if (visaCheck.status !== "confirmed") continue;

    const salary =
      item.salary_min && item.salary_max
        ? `$${Number(item.salary_min).toLocaleString()}–$${Number(item.salary_max).toLocaleString()}`
        : "";

    const cand = {
      title: item.position || item.title,
      company: item.company,
      location: item.location || "Worldwide / Relocation",
      country: item.location || "",
      remoteType: "remote",
      itCategory: itCheck.category,
      visaTypes: visaCheck.visaTypes,
      visaEvidence: visaCheck.evidence,
      postedAt: dateInfo.postedAt,
      applyUrl: item.apply_url || item.url,
      sourceUrl: item.url || `https://remoteok.com/remote-jobs/${item.id}`,
      sourceId: "remoteok",
      sourceName: "RemoteOK",
      sourceCategory: "api",
      salary,
      tags: Array.isArray(item.tags) ? item.tags.slice(0, 6) : [],
      rawText: plainDesc.slice(0, 2200),
      summary: plainDesc.slice(0, 220),
      verifiedBy: "api+rules",
    };

    if (matchesUserFilters(cand, filters)) {
      candidates.push(cand);
    }
  }

  return { scanned, candidates };
}

async function fetchRemotiveCandidates({ nowMs, maxDays, filters, signal }) {
  const url = filters.roleQuery
    ? `https://remotive.com/api/remote-jobs?category=software-dev&search=${encodeURIComponent(
        filters.roleQuery
      )}&limit=100`
    : "https://remotive.com/api/remote-jobs?category=software-dev&limit=100";

  const res = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, 10000, signal);
  if (!res.ok) throw new Error(`Remotive HTTP ${res.status}`);
  const data = await res.json();
  const list = Array.isArray(data?.jobs) ? data.jobs : [];

  let scanned = 0;
  const candidates = [];

  for (const item of list) {
    scanned++;
    const dateInfo = parseJobDate(item.publication_date, nowMs, maxDays);
    if (!dateInfo) continue;

    const plainDesc = stripHtmlToText(item.description || "");
    const itCheck = classifyItRole(item.title, plainDesc, item.tags);
    if (!itCheck.isIt) continue;

    const visaCheck = analyzeVisaSponsorship(plainDesc);
    if (visaCheck.status !== "confirmed") continue;

    const cand = {
      title: item.title,
      company: item.company_name,
      location: item.candidate_required_location || "Remote",
      country: item.candidate_required_location || "",
      remoteType: "remote",
      itCategory: itCheck.category,
      visaTypes: visaCheck.visaTypes,
      visaEvidence: visaCheck.evidence,
      postedAt: dateInfo.postedAt,
      applyUrl: item.url,
      sourceUrl: item.url,
      sourceId: "remotive",
      sourceName: "Remotive",
      sourceCategory: "api",
      salary: item.salary || "",
      tags: Array.isArray(item.tags) ? item.tags.slice(0, 6) : [],
      rawText: plainDesc.slice(0, 2200),
      summary: plainDesc.slice(0, 220),
      verifiedBy: "api+rules",
    };

    if (matchesUserFilters(cand, filters)) {
      candidates.push(cand);
    }
  }

  return { scanned, candidates };
}

async function fetchHimalayasCandidates({ nowMs, maxDays, filters, signal }) {
  const res = await fetchWithTimeout(
    "https://himalayas.app/jobs/api?limit=50&offset=0",
    { headers: { Accept: "application/json" } },
    10000,
    signal
  );
  if (!res.ok) throw new Error(`Himalayas HTTP ${res.status}`);
  const data = await res.json();
  const list = Array.isArray(data?.jobs) ? data.jobs : [];

  let scanned = 0;
  const candidates = [];

  for (const item of list) {
    scanned++;
    const dateInfo = parseJobDate(item.pubDate || item.createdAt, nowMs, maxDays);
    if (!dateInfo) continue;

    const plainDesc = stripHtmlToText(item.description || item.excerpt || "");
    const itCheck = classifyItRole(item.title, plainDesc, item.categories);
    if (!itCheck.isIt) continue;

    const visaCheck = analyzeVisaSponsorship(plainDesc);
    if (visaCheck.status !== "confirmed") continue;

    const locs = Array.isArray(item.locationRestrictions)
      ? item.locationRestrictions.join(", ")
      : "Worldwide";

    const cand = {
      title: item.title,
      company: item.companyName,
      location: locs || "Remote / Relocation",
      country: locs,
      remoteType: "remote",
      itCategory: itCheck.category,
      visaTypes: visaCheck.visaTypes,
      visaEvidence: visaCheck.evidence,
      postedAt: dateInfo.postedAt,
      applyUrl: item.applicationLink || item.guid,
      sourceUrl: item.guid || item.applicationLink,
      sourceId: "himalayas",
      sourceName: "Himalayas",
      sourceCategory: "api",
      tags: Array.isArray(item.categories) ? item.categories.slice(0, 6) : [],
      rawText: plainDesc.slice(0, 2200),
      summary: plainDesc.slice(0, 220),
      verifiedBy: "api+rules",
    };

    if (matchesUserFilters(cand, filters)) {
      candidates.push(cand);
    }
  }

  return { scanned, candidates };
}

async function fetchJobicyCandidates({ nowMs, maxDays, filters, signal }) {
  const res = await fetchWithTimeout(
    "https://jobicy.com/api/v2/remote-jobs?count=50&industry=dev",
    { headers: { Accept: "application/json" } },
    10000,
    signal
  );
  if (!res.ok) throw new Error(`Jobicy HTTP ${res.status}`);
  const data = await res.json();
  const list = Array.isArray(data?.jobs) ? data.jobs : [];

  let scanned = 0;
  const candidates = [];

  for (const item of list) {
    scanned++;
    const dateInfo = parseJobDate(item.pubDate, nowMs, maxDays);
    if (!dateInfo) continue;

    const plainDesc = stripHtmlToText(item.jobDescription || item.jobExcerpt || "");
    const itCheck = classifyItRole(item.jobTitle, plainDesc, item.jobIndustry);
    if (!itCheck.isIt) continue;

    const visaCheck = analyzeVisaSponsorship(plainDesc);
    if (visaCheck.status !== "confirmed") continue;

    const cand = {
      title: item.jobTitle,
      company: item.companyName,
      location: item.jobGeo || "Anywhere",
      country: item.jobGeo || "",
      remoteType: "remote",
      itCategory: itCheck.category,
      visaTypes: visaCheck.visaTypes,
      visaEvidence: visaCheck.evidence,
      postedAt: dateInfo.postedAt,
      applyUrl: item.url,
      sourceUrl: item.url,
      sourceId: "jobicy",
      sourceName: "Jobicy Dev",
      sourceCategory: "api",
      tags: Array.isArray(item.jobIndustry) ? item.jobIndustry.slice(0, 5) : [],
      rawText: plainDesc.slice(0, 2200),
      summary: plainDesc.slice(0, 220),
      verifiedBy: "api+rules",
    };

    if (matchesUserFilters(cand, filters)) {
      candidates.push(cand);
    }
  }

  return { scanned, candidates };
}

async function fetchHackerNewsCandidates({ nowMs, maxDays, filters, signal }) {
  const cutoffSec = Math.floor((nowMs - maxDays * 24 * 60 * 60 * 1000) / 1000);
  const rolePart = filters.roleQuery ? ` ${filters.roleQuery}` : "";

  const queries = [
    `https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(
      `visa sponsorship${rolePart}`
    )}&tags=comment&numericFilters=created_at_i>${cutoffSec}&hitsPerPage=40`,
    `https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(
      `visa${rolePart}`
    )}&tags=job&numericFilters=created_at_i>${cutoffSec}&hitsPerPage=25`,
  ];

  let scanned = 0;
  const candidates = [];
  const seenIds = new Set();

  for (const url of queries) {
    const res = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, 10000, signal);
    if (!res.ok) continue;
    const data = await res.json();
    const hits = Array.isArray(data?.hits) ? data.hits : [];

    for (const hit of hits) {
      if (!hit?.objectID || seenIds.has(hit.objectID)) continue;
      seenIds.add(hit.objectID);
      scanned++;

      const dateInfo = parseJobDate(hit.created_at_i || hit.created_at, nowMs, maxDays);
      if (!dateInfo) continue;

      const text = stripHtmlToText(hit.comment_text || hit.story_text || hit.title || "");
      if (text.length < 40) continue;

      const firstLine = text.split("\n")[0].slice(0, 110);
      const pseudoTitle = hit.title || firstLine;
      const itCheck = classifyItRole(pseudoTitle, text, []);
      if (!itCheck.isIt) continue;

      const visaCheck = analyzeVisaSponsorship(text);
      if (visaCheck.status !== "confirmed") continue;

      const itemUrl = hit.url || `https://news.ycombinator.com/item?id=${hit.objectID}`;
      const cand = {
        title: hit.title || firstLine,
        company: hit.author ? `HN (${hit.author})` : "YC / HN Startup",
        location: "See HN post",
        country: "",
        remoteType: /\bremote\b/i.test(text) ? "remote" : "unknown",
        itCategory: itCheck.category,
        visaTypes: visaCheck.visaTypes,
        visaEvidence: visaCheck.evidence,
        postedAt: dateInfo.postedAt,
        applyUrl: itemUrl,
        sourceUrl: `https://news.ycombinator.com/item?id=${hit.objectID}`,
        sourceId: "hackernews",
        sourceName: "Hacker News",
        sourceCategory: "social",
        rawText: text.slice(0, 2400),
        summary: text.slice(0, 220),
        verifiedBy: "hn-api+rules",
      };

      if (matchesUserFilters(cand, filters)) {
        candidates.push(cand);
      }
    }
  }

  return { scanned, candidates };
}

async function fetchRedditCandidates({ nowMs, maxDays, filters, signal }) {
  const query = filters.roleQuery
    ? `(visa OR sponsorship OR "blue card" OR H1B) Hiring ${filters.roleQuery}`
    : `(visa OR sponsorship OR "blue card" OR H1B OR relocation) Hiring`;

  const url = `https://www.reddit.com/r/forhire+IWantOutJobs+cscareerquestionsEU+TechJobs/search.json?q=${encodeURIComponent(
    query
  )}&restrict_sr=1&sort=new&t=month&limit=35`;

  const res = await fetchWithTimeout(
    url,
    { headers: { Accept: "application/json" } },
    10000,
    signal
  );
  if (!res.ok) throw new Error(`Reddit HTTP ${res.status}`);
  const data = await res.json();
  const children = Array.isArray(data?.data?.children) ? data.data.children : [];

  let scanned = 0;
  const candidates = [];

  for (const child of children) {
    const post = child?.data;
    if (!post) continue;
    scanned++;

    const title = String(post.title || "").trim();
    // Skip "[For Hire]" job seeker posts
    if (/\[for\s*hire\]/i.test(title) && !/\[hiring\]/i.test(title)) continue;

    const dateInfo = parseJobDate(post.created_utc, nowMs, maxDays);
    if (!dateInfo) continue;

    const body = String(post.selftext || "").trim();
    const combined = `${title}\n${body}`;
    const itCheck = classifyItRole(title, body, []);
    if (!itCheck.isIt) continue;

    const visaCheck = analyzeVisaSponsorship(combined);
    if (visaCheck.status !== "confirmed") continue;

    const postUrl = `https://www.reddit.com${post.permalink}`;
    const externalUrl =
      post.url && !post.url.includes("reddit.com") ? post.url : postUrl;

    const cand = {
      title: title.replace(/^\[hiring\]\s*/i, ""),
      company: `r/${post.subreddit || "reddit"}`,
      location: "See Reddit post",
      country: "",
      remoteType: /\bremote\b/i.test(combined) ? "remote" : "unknown",
      itCategory: itCheck.category,
      visaTypes: visaCheck.visaTypes,
      visaEvidence: visaCheck.evidence,
      postedAt: dateInfo.postedAt,
      applyUrl: externalUrl,
      sourceUrl: postUrl,
      sourceId: "reddit",
      sourceName: `Reddit r/${post.subreddit || "TechJobs"}`,
      sourceCategory: "social",
      rawText: combined.slice(0, 2400),
      summary: body ? body.slice(0, 220) : title,
      verifiedBy: "reddit+rules",
    };

    if (matchesUserFilters(cand, filters)) {
      candidates.push(cand);
    }
  }

  return { scanned, candidates };
}

// --- Custom Website / ATS / RSS Inspector ---

async function inspectAtsJsonFeed(atsInfo, source, { nowMs, maxDays, filters, signal }) {
  const res = await fetchWithTimeout(
    atsInfo.apiUrl,
    { headers: { Accept: "application/json" } },
    10000,
    signal
  );
  if (!res.ok) throw new Error(`${atsInfo.type} HTTP ${res.status}`);
  const data = await res.json();

  let rawItems = [];
  if (atsInfo.type === "greenhouse") {
    rawItems = (data?.jobs || []).map((j) => ({
      title: j.title,
      company: atsInfo.slug,
      location: j.location?.name || "",
      postedAtRaw: j.updated_at || j.first_published,
      applyUrl: j.absolute_url,
      rawText: stripHtmlToText(j.content || ""),
    }));
  } else if (atsInfo.type === "lever") {
    rawItems = (Array.isArray(data) ? data : []).map((j) => ({
      title: j.text,
      company: atsInfo.slug,
      location: j.categories?.location || "",
      postedAtRaw: j.createdAt,
      applyUrl: j.hostedUrl || j.applyUrl,
      rawText: `${j.descriptionPlain || ""}\n${(j.lists || [])
        .map((l) => `${l.text}: ${stripHtmlToText(l.content || "")}`)
        .join("\n")}`,
    }));
  } else if (atsInfo.type === "ashby") {
    rawItems = (data?.jobs || []).map((j) => ({
      title: j.title,
      company: atsInfo.slug,
      location: j.location || "",
      postedAtRaw: j.publishedAt,
      applyUrl: j.jobUrl || j.applyUrl,
      rawText: j.descriptionPlain || stripHtmlToText(j.descriptionHtml || ""),
    }));
  }

  let scanned = 0;
  const candidates = [];

  for (const item of rawItems) {
    scanned++;
    const dateInfo = parseJobDate(item.postedAtRaw, nowMs, maxDays);
    if (!dateInfo) continue;

    const itCheck = classifyItRole(item.title, item.rawText, []);
    if (!itCheck.isIt) continue;

    const visaCheck = analyzeVisaSponsorship(item.rawText);
    if (visaCheck.status !== "confirmed") continue;

    const cand = {
      title: item.title,
      company: source.name || item.company,
      location: item.location || "See posting",
      country: "",
      remoteType: /\bremote\b/i.test(`${item.location} ${item.rawText}`) ? "remote" : "unknown",
      itCategory: itCheck.category,
      visaTypes: visaCheck.visaTypes,
      visaEvidence: visaCheck.evidence,
      postedAt: dateInfo.postedAt,
      applyUrl: item.applyUrl,
      sourceUrl: source.url,
      sourceId: source.id,
      sourceName: source.name,
      sourceCategory: "custom",
      rawText: item.rawText.slice(0, 2200),
      summary: item.rawText.slice(0, 220),
      verifiedBy: `${atsInfo.type}-api+rules`,
    };

    if (matchesUserFilters(cand, filters)) {
      candidates.push(cand);
    }
  }

  return { scanned, candidates };
}

async function inspectCustomSourceDirect(source, { nowMs, maxDays, filters, signal }) {
  const atsInfo = detectAtsBoardApi(source.url);
  if (atsInfo) {
    return inspectAtsJsonFeed(atsInfo, source, { nowMs, maxDays, filters, signal });
  }

  const res = await fetchWithTimeout(
    source.url,
    { headers: { Accept: "text/html,application/xhtml+xml,application/xml,application/json" } },
    9000,
    signal
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const contentType = res.headers.get("content-type") || "";
  const body = await res.text();
  const candidates = [];
  let scanned = 0;

  // Check for RSS / Atom XML feeds
  if (contentType.includes("xml") || /<(?:rss|feed)\b/i.test(body.slice(0, 500))) {
    const itemRegex = /<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)>/gi;
    let m;
    while ((m = itemRegex.exec(body)) !== null) {
      scanned++;
      const block = m[1];
      const getTag = (tag) => {
        const r = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i");
        const hit = r.exec(block);
        return hit ? hit[1].replace(/^<!\[CDATA\[|\]\]>$/g, "").trim() : "";
      };
      const title = stripHtmlToText(getTag("title"));
      let link = getTag("link");
      if (!link) {
        const linkAttr = /<link[^>]+href=["']([^"']+)["']/i.exec(block);
        if (linkAttr) link = linkAttr[1];
      }
      const pubRaw = getTag("pubDate") || getTag("published") || getTag("updated");
      const desc = stripHtmlToText(getTag("description") || getTag("summary") || getTag("content"));

      const dateInfo = parseJobDate(pubRaw, nowMs, maxDays);
      if (!dateInfo) continue;

      const itCheck = classifyItRole(title, desc, []);
      if (!itCheck.isIt) continue;

      const visaCheck = analyzeVisaSponsorship(`${title} ${desc}`);
      if (visaCheck.status !== "confirmed") continue;

      const cand = {
        title,
        company: source.name,
        location: "See feed",
        country: "",
        remoteType: /\bremote\b/i.test(`${title} ${desc}`) ? "remote" : "unknown",
        itCategory: itCheck.category,
        visaTypes: visaCheck.visaTypes,
        visaEvidence: visaCheck.evidence,
        postedAt: dateInfo.postedAt,
        applyUrl: link || source.url,
        sourceUrl: source.url,
        sourceId: source.id,
        sourceName: source.name,
        sourceCategory: "custom",
        rawText: desc.slice(0, 2200),
        summary: desc.slice(0, 220),
        verifiedBy: "rss+rules",
      };
      if (matchesUserFilters(cand, filters)) {
        candidates.push(cand);
      }
    }
    return { scanned, candidates };
  }

  // HTML page: look for JobPosting JSON-LD blocks
  const postings = extractJobPostingJsonLd(body);
  for (const post of postings) {
    scanned++;
    const dateInfo = parseJobDate(post.datePosted, nowMs, maxDays);
    if (!dateInfo) continue;

    const itCheck = classifyItRole(post.title, post.description, []);
    if (!itCheck.isIt) continue;

    const visaCheck = analyzeVisaSponsorship(`${post.title} ${post.description}`);
    if (visaCheck.status !== "confirmed") continue;

    const cand = {
      title: post.title,
      company: post.company || source.name,
      location: post.location || "See posting",
      country: post.country || "",
      remoteType: post.remoteType || "unknown",
      itCategory: itCheck.category,
      visaTypes: visaCheck.visaTypes,
      visaEvidence: visaCheck.evidence,
      postedAt: dateInfo.postedAt,
      applyUrl: post.url || source.url,
      sourceUrl: source.url,
      sourceId: source.id,
      sourceName: source.name,
      sourceCategory: "custom",
      rawText: post.description.slice(0, 2200),
      summary: post.description.slice(0, 220),
      verifiedBy: "jsonld+rules",
    };

    if (matchesUserFilters(cand, filters)) {
      candidates.push(cand);
    }
  }

  return { scanned: Math.max(scanned, 1), candidates };
}

// --- Gemini AI Batch Verification & Grounded Search Missions ---

async function verifyCandidatesWithGemini({
  candidates,
  apiKey,
  model,
  nowMs,
  maxDays,
  signal,
}) {
  if (!candidates.length) return [];

  const chunks = [];
  for (let i = 0; i < candidates.length; i += 12) {
    chunks.push(candidates.slice(i, i + 12));
  }

  const verifiedAll = [];

  for (const batch of chunks) {
    const compactInput = batch.map((c, idx) => ({
      candidateIndex: idx,
      title: c.title,
      company: c.company,
      location: c.location,
      postedAt: c.postedAt,
      sourceName: c.sourceName,
      explicitSponsoredFlag: Boolean(c.explicitSponsoredFlag),
      excerpt: String(c.rawText || c.summary || "").slice(0, 1200),
    }));

    try {
      const { parsed } = await runStructuredJsonInteraction({
        apiKey,
        model: model === "gemini-4-carbon" ? "gemini-helium" : model,
        thinkingDepth: "minimal",
        systemInstruction:
          "You are a strict IT Visa-Sponsorship Job Verifier. For each candidate: 1) Confirm isItRole=true ONLY if it is an IT/software/tech/data/cloud/security/QA/sysadmin role. 2) Confirm offersVisaSponsorship=true ONLY if the employer explicitly offers visa sponsorship, EU Blue Card, Skilled Worker visa, H-1B sponsorship, or work permit sponsorship (reject any post that says 'no sponsorship', 'unable to sponsor', 'must already be authorized', or is a candidate looking for a job '[For Hire]'). 3) Provide exact verbatim visaEvidence quote from the excerpt.",
        prompt: JSON.stringify(compactInput),
        schema: VERIFY_BATCH_SCHEMA,
        signal,
      });

      const resultsByIdx = new Map();
      for (const r of parsed?.results || []) {
        resultsByIdx.set(r.candidateIndex, r);
      }

      for (let idx = 0; idx < batch.length; idx++) {
        const orig = batch[idx];
        const ai = resultsByIdx.get(idx);

        if (ai) {
          if (!ai.isItRole || !ai.offersVisaSponsorship) {
            continue;
          }
          const finalized = finalizeVerifiedJob(
            {
              ...orig,
              title: ai.title || orig.title,
              company: ai.company || orig.company,
              country: ai.country || orig.country,
              remoteType: ai.remoteType || orig.remoteType,
              itCategory: ai.itCategory || orig.itCategory,
              visaTypes:
                Array.isArray(ai.visaTypes) && ai.visaTypes.length > 0
                  ? ai.visaTypes
                  : orig.visaTypes,
              visaEvidence: ai.visaEvidence || orig.visaEvidence,
              summary: ai.summary || orig.summary,
              tags:
                Array.isArray(ai.tags) && ai.tags.length > 0 ? ai.tags : orig.tags,
              aiConfirmedIt: true,
              aiConfirmedVisa: true,
              verifiedBy: `${orig.verifiedBy}+gemini`,
            },
            nowMs,
            maxDays
          );
          if (finalized.job) verifiedAll.push(finalized.job);
        } else {
          const finalized = finalizeVerifiedJob(orig, nowMs, maxDays);
          if (finalized.job) verifiedAll.push(finalized.job);
        }
      }
    } catch (err) {
      if (err.name === "AbortError") throw err;
      // Deterministic fallback if AI verification step temporarily fails
      for (const orig of batch) {
        const finalized = finalizeVerifiedJob(orig, nowMs, maxDays);
        if (finalized.job) verifiedAll.push(finalized.job);
      }
    }
  }

  return verifiedAll;
}

async function reverifyDiscoveredJobLive(rawJob, { nowMs, maxDays, signal }) {
  const targetUrl = canonicalizeJobUrl(rawJob.applyUrl) || canonicalizeJobUrl(rawJob.sourceUrl);
  if (!targetUrl) return { rejected: "missing_url" };

  let enriched = { ...rawJob };
  let liveChecked = false;

  try {
    const res = await fetchWithTimeout(
      targetUrl,
      { headers: { Accept: "text/html,application/xhtml+xml,application/json" } },
      6500,
      signal
    );

    if (res.status === 404 || res.status === 410) {
      return { rejected: "dead_link" };
    }

    if (res.ok) {
      const text = await res.text();
      liveChecked = true;

      // 1. Check JSON-LD JobPosting datePosted first (most authoritative!)
      const postings = extractJobPostingJsonLd(text);
      if (postings.length > 0 && postings[0].datePosted) {
        const liveDate = parseJobDate(postings[0].datePosted, nowMs, maxDays);
        if (!liveDate) {
          return { rejected: "stale_live_date" };
        }
        enriched.postedAt = liveDate.postedAt;
        if (postings[0].company && !enriched.company) {
          enriched.company = postings[0].company;
        }
      } else {
        const metaDate = extractPageMetaDate(text);
        if (metaDate) {
          const parsedMeta = parseJobDate(metaDate, nowMs, maxDays);
          if (!parsedMeta) {
            return { rejected: "stale_live_date" };
          }
          enriched.postedAt = parsedMeta.postedAt;
        }
      }

      // 2. Check full page text for negative no-sponsorship clauses
      const plainText = stripHtmlToText(text);
      if (plainText.length > 20) {
        const visaCheck = analyzeVisaSponsorship(plainText);
        if (visaCheck.status === "rejected") {
          return { rejected: "negative_clause_on_page" };
        }
        if (visaCheck.status === "confirmed") {
          enriched.visaEvidence = visaCheck.evidence;
          if (visaCheck.visaTypes.length > 0) {
            enriched.visaTypes = visaCheck.visaTypes;
          }
        }
      }
    }
  } catch (err) {
    if (err.name === "AbortError" && signal?.aborted) throw err;
    // Site may block direct unauthenticated fetch (e.g. LinkedIn / X); keep Gemini verified record
  }

  enriched.verifiedBy = liveChecked ? "search+live-page" : "search+url-context";
  enriched.aiConfirmedIt = true;
  enriched.aiConfirmedVisa = true;

  return finalizeVerifiedJob(enriched, nowMs, maxDays);
}

function buildGroundedMissions({ enabledSourceIds, customSources, filters, cutoffIso, todayIso, maxDays }) {
  const rolePhrase = filters.roleQuery
    ? `"${filters.roleQuery}" IT / software`
    : "IT, software engineering, DevOps, cloud, AI/ML, cybersecurity, data, QA";
  const countryPhrase =
    filters.country && !/^(all|global)$/i.test(filters.country)
      ? `in ${filters.country}`
      : "globally (UK, Europe/Germany/Netherlands, USA, Canada, Australia, UAE, or Remote+Visa)";
  const remoteClause = filters.remoteOnly ? "Must be remote-friendly with visa/relocation support." : "";

  const missions = [];

  if (enabledSourceIds.has("visa_boards")) {
    missions.push({
      id: "visa_boards",
      name: "Visa Job Portals",
      category: "portal",
      instruction: `Search dedicated tech visa-sponsorship job portals (relocate.me, visasponsor.jobs, landing.jobs, vanhack.com, eurotechjobs.com) for ${rolePhrase} jobs ${countryPhrase} posted between ${cutoffIso} and ${todayIso} (strictly <= ${maxDays} days old). ${remoteClause} Use url_context to inspect actual job pages and confirm explicit visa sponsorship.`,
    });
  }

  if (enabledSourceIds.has("mainstream_portals")) {
    missions.push({
      id: "mainstream_portals",
      name: "Global Job Boards",
      category: "portal",
      instruction: `Search LinkedIn Jobs (linkedin.com/jobs), Indeed, Glassdoor, and Wellfound for ${rolePhrase} jobs ${countryPhrase} that explicitly state visa sponsorship / H-1B / EU Blue Card / Skilled Worker visa, posted between ${cutoffIso} and ${todayIso} (<= ${maxDays} days ago). ${remoteClause} Inspect result URLs to confirm exact posting date and sponsorship wording.`,
    });
  }

  if (enabledSourceIds.has("ats_boards")) {
    missions.push({
      id: "ats_boards",
      name: "Company ATS Boards",
      category: "ats",
      instruction: `Search company ATS career portals (site:boards.greenhouse.io, site:jobs.lever.co, site:jobs.ashbyhq.com, site:apply.workable.com, site:jobs.smartrecruiters.com) for ${rolePhrase} positions ${countryPhrase} mentioning "visa sponsorship", "relocation and visa", "EU Blue Card", or "Skilled Worker visa" posted after ${cutoffIso}. ${remoteClause} Inspect the ATS pages with url_context to verify they do NOT say "no sponsorship".`,
    });
  }

  if (enabledSourceIds.has("social_x") || enabledSourceIds.has("social_linkedin") || enabledSourceIds.has("social_dev")) {
    const socialTargets = [];
    if (enabledSourceIds.has("social_x")) {
      socialTargets.push("X/Twitter (site:x.com, site:twitter.com) #visasponsorship #techjobs #hiring");
    }
    if (enabledSourceIds.has("social_linkedin")) {
      socialTargets.push("LinkedIn hiring posts (site:linkedin.com/posts) by tech recruiters/founders");
    }
    if (enabledSourceIds.has("social_dev")) {
      socialTargets.push("Dev.to, Mastodon/Fosstodon (#hiring #visasponsorship), and GitHub jobs");
    }

    missions.push({
      id: "social_accounts",
      name: "Social Media & Accounts",
      category: "social",
      instruction: `Inspect recent social media posts and hiring accounts on ${socialTargets.join(
        "; "
      )} for ${rolePhrase} openings ${countryPhrase} offering explicit visa sponsorship, posted strictly between ${cutoffIso} and ${todayIso} (last ${maxDays} days). ${remoteClause} Only include real job openings (not job-seekers) with a direct URL and verified posting date.`,
    });
  }

  // Custom websites & social media accounts added by the user
  const enabledCustom = (customSources || []).filter((s) => s && s.enabled);
  if (enabledCustom.length > 0) {
    const targetList = enabledCustom
      .map((s) => (s.handle ? `${s.name} (${s.url} / ${s.handle})` : `${s.name} (${s.url})`))
      .join(", ");
    missions.push({
      id: "custom_sources",
      name: "Custom Sites & Accounts",
      category: "custom",
      instruction: `Inspect these specific user-specified websites, career pages, and social media accounts: ${targetList}. Use google_search (with site: or handle queries) and url_context to find ${rolePhrase} jobs ${countryPhrase} posted between ${cutoffIso} and ${todayIso} (<= ${maxDays} days) that explicitly offer visa sponsorship. ${remoteClause}`,
    });
  }

  return missions;
}

async function runSingleGroundedMission(
  mission,
  { apiKey, model, thinkingDepth, nowMs, maxDays, todayIso, cutoffIso, filters, signal, onLog }
) {
  const systemInstruction = `You are Vox's autonomous Visa-Sponsorship IT Job Inspector.
Current date: ${todayIso}. Strict 15-day window cutoff: ${cutoffIso} (maximum ${maxDays} days old).
Rules you MUST enforce strictly:
1. Use google_search and url_context to inspect live pages and social posts.
2. Every job MUST be IT / Software / Tech / Cloud / Data / Security / QA / Engineering related.
3. Every job MUST explicitly confirm visa sponsorship (e.g. visa sponsorship provided, H-1B, Skilled Worker visa, EU Blue Card, work permit sponsorship). NEVER include jobs that say "no sponsorship", "unable to sponsor", or "must already be authorized".
4. Every job MUST have a verifiable posting date between ${cutoffIso} and ${todayIso}. If the date is missing, vague, or older than ${maxDays} days, EXCLUDE IT.
5. Never invent URLs, companies, or dates. Copy exact applyUrl/sourceUrl from pages you inspected.
6. Return strictly valid JSON matching the schema: { "jobs": [...] }. If no qualifying fresh jobs are found, return { "jobs": [] }.`;

  const searchResult = await runGroundedSearchInteraction({
    apiKey,
    model,
    thinkingDepth,
    systemInstruction,
    prompt: mission.instruction,
    responseSchema: DISCOVERED_JOBS_SCHEMA,
    signal,
    onSearchQueries: (fresh) => {
      for (const q of fresh) {
        onLog?.({
          source: mission.name,
          level: "info",
          message: `Searching: ${q}`,
        });
      }
    },
    onUrlInspect: (fresh) => {
      for (const u of fresh) {
        onLog?.({
          source: mission.name,
          level: "info",
          message: `Inspecting URL: ${u.url}`,
        });
      }
    },
  });

  const rawJobs = Array.isArray(searchResult.parsed?.jobs) ? searchResult.parsed.jobs : [];
  const verifiedJobs = [];
  let rejectedCount = 0;

  // Live re-verification in batches of 4
  for (let i = 0; i < rawJobs.length; i += 4) {
    const chunk = rawJobs.slice(i, i + 4);
    const results = await Promise.all(
      chunk.map((rawJob) =>
        reverifyDiscoveredJobLive(
          {
            ...rawJob,
            sourceId: mission.id,
            sourceName: rawJob.sourcePlatform || mission.name,
            sourceCategory: mission.category,
          },
          { nowMs, maxDays, signal }
        )
      )
    );

    for (const r of results) {
      if (r.job && matchesUserFilters(r.job, filters)) {
        verifiedJobs.push(r.job);
      } else {
        rejectedCount++;
      }
    }
  }

  return {
    scanned: rawJobs.length,
    rejectedCount,
    jobs: verifiedJobs,
    queries: searchResult.searchQueries,
    inspectedUrls: searchResult.inspectedUrls,
  };
}

// --- Main Autonomous Inspection Orchestrator ---

export async function runAutonomousJobInspection({
  apiKey = "",
  model = "gemini-helium",
  thinkingDepth = "balanced",
  filters = {},
  customSources = [],
  signal,
  onSourceProgress,
  onLog,
  onJobsUpdated,
}) {
  const hasApiKey = Boolean(apiKey && apiKey.trim());

  const nowMs = Date.now();
  const maxDays = clampMaxAgeDays(filters.maxAgeDays ?? MAX_JOB_AGE_DAYS);
  const todayIso = new Date(nowMs).toISOString().slice(0, 10);
  const cutoffIso = new Date(nowMs - maxDays * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);

  const enabledList = Array.isArray(filters.enabledSourceIds)
    ? filters.enabledSourceIds
    : DEFAULT_JOB_SOURCES.map((s) => s.id);
  const enabledSourceIds = new Set(enabledList);

  const normalizedFilters = {
    roleQuery: String(filters.roleQuery || "").trim(),
    country: String(filters.country || "").trim(),
    remoteOnly: Boolean(filters.remoteOnly),
    maxAgeDays: maxDays,
  };

  let totalScanned = 0;
  let totalMatched = 0;
  let totalRejected = 0;
  let totalNewlyAdded = 0;
  const allDiscoveredThisRun = [];
  const seenKeysThisRun = new Set();

  const recordJobsBatch = async (sourceName, newJobs) => {
    const deduped = [];
    for (const j of newJobs) {
      const k = j.canonicalKey;
      const tc = j.titleCompanyKey;
      if (seenKeysThisRun.has(k) || (tc && seenKeysThisRun.has(`tc:${tc}`))) continue;
      seenKeysThisRun.add(k);
      if (tc) seenKeysThisRun.add(`tc:${tc}`);
      deduped.push(j);
    }

    if (deduped.length === 0) return { newlyAdded: [], allJobs: null };
    allDiscoveredThisRun.push(...deduped);
    totalMatched += deduped.length;

    const { jobs: storedJobs, newlyAdded } = await mergeVerifiedJobs(deduped, maxDays);
    totalNewlyAdded += newlyAdded.length;
    onJobsUpdated?.({ jobs: storedJobs, newlyAdded, sourceName });
    return { newlyAdded, allJobs: storedJobs };
  };

  onLog?.({
    source: "Inspector",
    level: "info",
    message: `Starting multi-platform scan (window: ${cutoffIso} to ${todayIso}, <= ${maxDays}d)`,
  });

  // Phase 1: Direct Live APIs & Feeds (fast + deterministic timestamps)
  const feedAdapters = [
    { id: "arbeitnow", name: "Arbeitnow", category: "api", fn: fetchArbeitnowCandidates },
    { id: "remoteok", name: "RemoteOK", category: "api", fn: fetchRemoteOkCandidates },
    { id: "remotive", name: "Remotive", category: "api", fn: fetchRemotiveCandidates },
    { id: "himalayas", name: "Himalayas", category: "api", fn: fetchHimalayasCandidates },
    { id: "jobicy", name: "Jobicy Dev", category: "api", fn: fetchJobicyCandidates },
    { id: "hackernews", name: "Hacker News", category: "social", fn: fetchHackerNewsCandidates },
    { id: "reddit", name: "Reddit Tech", category: "social", fn: fetchRedditCandidates },
  ].filter((a) => enabledSourceIds.has(a.id));

  const rawFeedCandidates = [];

  await Promise.all(
    feedAdapters.map(async (adapter) => {
      onSourceProgress?.({
        sourceId: adapter.id,
        sourceName: adapter.name,
        category: adapter.category,
        status: "running",
        scannedCount: 0,
        matchedCount: 0,
      });

      try {
        const { scanned, candidates } = await adapter.fn({
          nowMs,
          maxDays,
          filters: normalizedFilters,
          signal,
        });
        totalScanned += scanned;
        rawFeedCandidates.push(...candidates);

        onSourceProgress?.({
          sourceId: adapter.id,
          sourceName: adapter.name,
          category: adapter.category,
          status: "done",
          scannedCount: scanned,
          matchedCount: candidates.length,
        });
        onLog?.({
          source: adapter.name,
          level: "ok",
          message: `Scanned ${scanned} fresh entries, ${candidates.length} candidate(s) queued for AI verification.`,
        });
      } catch (err) {
        if (err.name === "AbortError" && signal?.aborted) throw err;
        onSourceProgress?.({
          sourceId: adapter.id,
          sourceName: adapter.name,
          category: adapter.category,
          status: "error",
          error: err.message,
        });
        onLog?.({
          source: adapter.name,
          level: "warn",
          message: `Skipped (${err.message})`,
        });
      }
    })
  );

  // Direct Custom Website / ATS / RSS inspection
  const enabledCustom = (customSources || []).filter((s) => s && s.enabled);
  for (const customSrc of enabledCustom) {
    if (signal?.aborted) break;
    if (customSrc.kind === "social") continue; // Handled via grounded search mission

    onSourceProgress?.({
      sourceId: customSrc.id,
      sourceName: customSrc.name,
      category: "custom",
      status: "running",
    });

    try {
      const { scanned, candidates } = await inspectCustomSourceDirect(customSrc, {
        nowMs,
        maxDays,
        filters: normalizedFilters,
        signal,
      });
      totalScanned += scanned;
      rawFeedCandidates.push(...candidates);
      onSourceProgress?.({
        sourceId: customSrc.id,
        sourceName: customSrc.name,
        category: "custom",
        status: "done",
        scannedCount: scanned,
        matchedCount: candidates.length,
      });
      onLog?.({
        source: customSrc.name,
        level: "ok",
        message: `Inspected directly: ${candidates.length} candidate(s) found.`,
      });
    } catch (err) {
      if (err.name === "AbortError" && signal?.aborted) throw err;
      onSourceProgress?.({
        sourceId: customSrc.id,
        sourceName: customSrc.name,
        category: "custom",
        status: "warn",
      });
      onLog?.({
        source: customSrc.name,
        level: "warn",
        message: `Direct fetch blocked/limited (${err.message}); handing off to Gemini URL Context.`,
      });
    }
  }

  // Deduplicate feed candidates before AI verification
  const uniqueFeedCandidates = [];
  const seenFeedKeys = new Set();
  for (const cand of rawFeedCandidates) {
    const k = buildJobCanonicalKey(cand) || `${cand.company}::${cand.title}`;
    if (seenFeedKeys.has(k)) continue;
    seenFeedKeys.add(k);
    uniqueFeedCandidates.push(cand);
  }

  // Verify direct feed candidates (AI + strict rules if API key set, or strict rules immediately) & flush to list
  if (uniqueFeedCandidates.length > 0 && !signal?.aborted) {
    let verifiedFeeds = [];
    if (hasApiKey) {
      onLog?.({
        source: "AI Verifier",
        level: "info",
        message: `Verifying ${uniqueFeedCandidates.length} feed candidate(s) with Gemini + strict rules…`,
      });
      verifiedFeeds = await verifyCandidatesWithGemini({
        candidates: uniqueFeedCandidates,
        apiKey,
        model,
        nowMs,
        maxDays,
        signal,
      });
    } else {
      onLog?.({
        source: "Rule Verifier",
        level: "info",
        message: `Verifying ${uniqueFeedCandidates.length} feed candidate(s) with strict IT + Visa + <=${maxDays}d rules…`,
      });
      for (const cand of uniqueFeedCandidates) {
        const finalized = finalizeVerifiedJob(cand, nowMs, maxDays);
        if (finalized.job) verifiedFeeds.push(finalized.job);
      }
    }
    totalRejected += Math.max(0, uniqueFeedCandidates.length - verifiedFeeds.length);

    if (verifiedFeeds.length > 0) {
      await recordJobsBatch("Live Tech Feeds", verifiedFeeds);
      onLog?.({
        source: hasApiKey ? "AI Verifier" : "Rule Verifier",
        level: "ok",
        message: `Verified & added ${verifiedFeeds.length} job(s) from live APIs/feeds.`,
      });
    }
  }

  // Phase 2: Autonomous Gemini Web & Social Media Inspection Missions
  const missions = buildGroundedMissions({
    enabledSourceIds,
    customSources: enabledCustom,
    filters: normalizedFilters,
    cutoffIso,
    todayIso,
    maxDays,
  });

  if (!hasApiKey && missions.length > 0) {
    onLog?.({
      source: "Gemini Search",
      level: "warn",
      message:
        "Gemini API key is not set yet — skipped AI Web/Social search missions. Add your Gemini API key in Settings anytime to scan LinkedIn, X/Twitter, Greenhouse, Lever & Ashby via Google Search.",
    });
    for (const mission of missions) {
      onSourceProgress?.({
        sourceId: mission.id,
        sourceName: mission.name,
        category: mission.category,
        status: "warn",
        error: "Requires Gemini API key",
      });
    }
  }

  for (const mission of hasApiKey ? missions : []) {
    if (signal?.aborted) break;

    onSourceProgress?.({
      sourceId: mission.id,
      sourceName: mission.name,
      category: mission.category,
      status: "running",
    });

    try {
      const result = await runSingleGroundedMission(mission, {
        apiKey,
        model,
        thinkingDepth,
        nowMs,
        maxDays,
        todayIso,
        cutoffIso,
        filters: normalizedFilters,
        signal,
        onLog,
      });

      totalScanned += result.scanned;
      totalRejected += result.rejectedCount;

      if (result.jobs.length > 0) {
        await recordJobsBatch(mission.name, result.jobs);
      }

      onSourceProgress?.({
        sourceId: mission.id,
        sourceName: mission.name,
        category: mission.category,
        status: "done",
        scannedCount: result.scanned,
        matchedCount: result.jobs.length,
      });
      onLog?.({
        source: mission.name,
        level: "ok",
        message: `Completed: ${result.jobs.length} verified IT visa job(s) (<= ${maxDays}d)${
          result.rejectedCount ? `, ${result.rejectedCount} filtered out` : ""
        }.`,
      });
    } catch (err) {
      if (err.name === "AbortError") throw err;
      onSourceProgress?.({
        sourceId: mission.id,
        sourceName: mission.name,
        category: mission.category,
        status: "error",
        error: err.message,
      });
      onLog?.({
        source: mission.name,
        level: "error",
        message: `Mission failed: ${err.message}`,
      });
    }
  }

  const scanMeta = {
    lastRunAt: nowMs,
    cutoffIso,
    todayIso,
    maxAgeDays: maxDays,
    totalScanned,
    totalMatched,
    totalRejected,
    totalNewlyAdded,
  };
  await saveVisaScanMeta(scanMeta);

  return {
    scanMeta,
    discoveredJobs: allDiscoveredThisRun,
  };
}

// --- Active Browser Tab Scanner (for logged-in LinkedIn / X / Career Pages) ---

export async function inspectActiveChromeTab({
  apiKey = "",
  model = "gemini-helium",
  maxAgeDays = MAX_JOB_AGE_DAYS,
  signal,
  onLog,
}) {
  const hasApiKey = Boolean(apiKey && apiKey.trim());

  if (!chrome.tabs?.query || !chrome.scripting?.executeScript) {
    throw new Error("Tab inspection permission is unavailable.");
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url || !/^https?:\/\//i.test(tab.url)) {
    throw new Error("Open an HTTP/HTTPS job board or social media page in the active tab first.");
  }

  onLog?.({
    source: "Active Tab",
    level: "info",
    message: `Reading visible page content from ${tab.url}`,
  });

  const [execResult] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => {
      const jsonLdScripts = Array.from(
        document.querySelectorAll('script[type="application/ld+json"]')
      )
        .map((el) => el.textContent || "")
        .slice(0, 12);

      const timeTags = Array.from(document.querySelectorAll("time"))
        .map((el) => ({
          datetime: el.getAttribute("datetime") || "",
          text: (el.textContent || "").trim(),
        }))
        .slice(0, 40);

      const jobLinks = Array.from(document.querySelectorAll("a[href]"))
        .map((a) => ({
          text: (a.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120),
          href: a.href,
        }))
        .filter((l) => l.text.length >= 6 && /^https?:\/\//i.test(l.href))
        .slice(0, 120);

      return {
        url: location.href,
        title: document.title,
        jsonLdScripts,
        timeTags,
        jobLinks,
        bodyText: (document.body?.innerText || "").slice(0, 18000),
      };
    },
  });

  const snapshot = execResult?.result;
  if (!snapshot) {
    throw new Error("Could not read page content from the active tab.");
  }

  const nowMs = Date.now();
  const maxDays = clampMaxAgeDays(maxAgeDays);
  const todayIso = new Date(nowMs).toISOString().slice(0, 10);
  const cutoffIso = new Date(nowMs - maxDays * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);

  // 1. Parse JSON-LD JobPostings directly if present
  const syntheticHtml = snapshot.jsonLdScripts
    .map((s) => `<script type="application/ld+json">${s}</script>`)
    .join("\n");
  const jsonLdPostings = extractJobPostingJsonLd(syntheticHtml);

  const directJobs = [];
  for (const post of jsonLdPostings) {
    const fin = finalizeVerifiedJob(
      {
        title: post.title,
        company: post.company,
        location: post.location,
        country: post.country,
        remoteType: post.remoteType,
        postedAt: post.datePosted,
        applyUrl: post.url || snapshot.url,
        sourceUrl: snapshot.url,
        sourceId: "active_tab",
        sourceName: "Active Tab",
        sourceCategory: "active_tab",
        rawText: post.description,
        summary: post.description.slice(0, 220),
        verifiedBy: "active-tab-jsonld",
      },
      nowMs,
      maxDays
    );
    if (fin.job) directJobs.push(fin.job);
  }

  // 2. Ask Gemini (when configured) to inspect visible tab text + links + timestamps
  const aiJobs = [];
  if (hasApiKey) {
    const promptPayload = {
      pageUrl: snapshot.url,
      pageTitle: snapshot.title,
      todayIso,
      cutoffIso,
      maxAgeDays: maxDays,
      timeTags: snapshot.timeTags,
      links: snapshot.jobLinks.slice(0, 80),
      visibleText: snapshot.bodyText,
    };

    const { parsed } = await runStructuredJsonInteraction({
      apiKey,
      model,
      thinkingDepth: "low",
      systemInstruction: `Extract ONLY IT/software/tech job openings visible in this browser tab snapshot that:
1. Explicitly offer visa sponsorship (H-1B, Skilled Worker, EU Blue Card, relocation+visa, work permit sponsorship) — NEVER include jobs saying "no sponsorship" or "must already be authorized".
2. Were posted within the last ${maxDays} days (between ${cutoffIso} and ${todayIso}). Use exact dates or relative timestamps from the page. Exclude jobs older than ${maxDays} days or without a recent date.
3. Have a real URL from the page links or pageUrl.`,
      prompt: JSON.stringify(promptPayload),
      schema: DISCOVERED_JOBS_SCHEMA,
      signal,
    });

    for (const raw of parsed?.jobs || []) {
      const fin = finalizeVerifiedJob(
        {
          ...raw,
          applyUrl: raw.applyUrl || snapshot.url,
          sourceUrl: raw.sourceUrl || snapshot.url,
          sourceId: "active_tab",
          sourceName: raw.sourcePlatform || "Active Tab",
          sourceCategory: "active_tab",
          aiConfirmedIt: true,
          aiConfirmedVisa: true,
          verifiedBy: "active-tab+gemini",
        },
        nowMs,
        maxDays
      );
      if (fin.job) aiJobs.push(fin.job);
    }
  } else {
    onLog?.({
      source: "Active Tab",
      level: "warn",
      message:
        "No Gemini API key set — scanned structured JSON-LD postings on page. Add a Gemini API key to scan arbitrary social feeds/text.",
    });
  }

  const combined = [...directJobs, ...aiJobs];
  const { jobs: storedJobs, newlyAdded } = await mergeVerifiedJobs(combined, maxDays);

  onLog?.({
    source: "Active Tab",
    level: "ok",
    message: `Active tab scan complete: ${combined.length} verified job(s), ${newlyAdded.length} new added.`,
  });

  return {
    tabUrl: snapshot.url,
    foundCount: combined.length,
    newlyAdded,
    allJobs: storedJobs,
  };
}
