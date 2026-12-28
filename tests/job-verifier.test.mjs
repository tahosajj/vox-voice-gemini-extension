import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_JOB_AGE_DAYS,
  analyzeVisaSponsorship,
  buildJobCanonicalKey,
  canonicalizeJobUrl,
  classifyItRole,
  detectAtsBoardApi,
  extractJobPostingJsonLd,
  extractPageMetaDate,
  normalizeCustomSourceInput,
  parseJobDate,
  stripHtmlToText,
} from "../job-verifier.js";
import {
  DEFAULT_JOB_SOURCES,
  clampMaxAgeDays,
  mergeJobsList,
  pruneExpiredJobs,
} from "../storage.js";
import { extractJsonPayload } from "../gemini-client.js";

const NOW_MS = Date.parse("2026-12-28T07:00:00.000Z");

test("parseJobDate strictly enforces <= 15 days freshness", () => {
  // Fresh dates
  const today = parseJobDate("2026-12-28T05:00:00Z", NOW_MS);
  assert.ok(today);
  assert.equal(today.ageDays, 0);
  assert.equal(today.ageLabel, "Today");

  const fiveDaysAgo = parseJobDate("5 days ago", NOW_MS);
  assert.ok(fiveDaysAgo);
  assert.equal(fiveDaysAgo.ageDays, 5);

  const twoWeeksAgo = parseJobDate("2 weeks ago", NOW_MS);
  assert.ok(twoWeeksAgo);
  assert.equal(twoWeeksAgo.ageDays, 14);

  const boundaryDay = parseJobDate("2026-12-13", NOW_MS);
  assert.ok(boundaryDay);
  assert.equal(boundaryDay.ageDays, 14);

  const unixFreshSec = Math.floor((NOW_MS - 3 * 86400 * 1000) / 1000);
  assert.ok(parseJobDate(unixFreshSec, NOW_MS));

  // Stale / invalid dates MUST be rejected
  assert.equal(parseJobDate("16 days ago", NOW_MS), null);
  assert.equal(parseJobDate("3 weeks ago", NOW_MS), null);
  assert.equal(parseJobDate("1 month ago", NOW_MS), null);
  assert.equal(parseJobDate("30+ days ago", NOW_MS), null);
  assert.equal(parseJobDate("2026-12-12", NOW_MS), null);
  assert.equal(parseJobDate("2025-12-20T10:00:00Z", NOW_MS), null);
  assert.equal(parseJobDate("unknown", NOW_MS), null);
  assert.equal(parseJobDate("", NOW_MS), null);
  assert.equal(parseJobDate("15+", NOW_MS), null);

  // Max days cannot exceed 15
  assert.equal(clampMaxAgeDays(90), MAX_JOB_AGE_DAYS);
  assert.equal(parseJobDate("20 days ago", NOW_MS, 30), null);
});

test("classifyItRole accepts IT roles and excludes non-IT occupations", () => {
  assert.equal(classifyItRole("Senior Backend Engineer (Go/Kubernetes)").isIt, true);
  assert.equal(classifyItRole("DevOps / SRE Engineer").isIt, true);
  assert.equal(classifyItRole("AI / ML Engineer - LLM Platform").isIt, true);
  assert.equal(classifyItRole("Cybersecurity Analyst").isIt, true);
  assert.equal(classifyItRole("QA Automation Engineer (SDET)").isIt, true);

  assert.equal(classifyItRole("Registered Nurse - ICU").isIt, false);
  assert.equal(classifyItRole("Long-Haul Truck Driver").isIt, false);
  assert.equal(classifyItRole("Restaurant Head Chef").isIt, false);
  assert.equal(classifyItRole("Account Executive", "B2B SaaS outbound sales").isIt, false);
});

test("analyzeVisaSponsorship verifies explicit sponsorship and rejects negative clauses", () => {
  const positive = analyzeVisaSponsorship(
    "Join our Berlin engineering team. Full EU Blue Card and visa sponsorship provided along with relocation support."
  );
  assert.equal(positive.status, "confirmed");
  assert.ok(positive.visaTypes.includes("Visa Sponsorship"));
  assert.ok(positive.visaTypes.includes("EU Blue Card"));
  assert.match(positive.evidence, /visa sponsorship/i);

  const ukPositive = analyzeVisaSponsorship(
    "We are an approved sponsor offering Skilled Worker visa sponsorship for senior engineers."
  );
  assert.equal(ukPositive.status, "confirmed");
  assert.ok(ukPositive.visaTypes.includes("UK Skilled Worker"));

  // Disqualifying clauses MUST reject even if flag or other words exist
  const neg1 = analyzeVisaSponsorship(
    "Great backend role. Note: we do not offer visa sponsorship at this time."
  );
  assert.equal(neg1.status, "rejected");

  const neg2 = analyzeVisaSponsorship(
    "Senior Cloud Engineer. Candidates must be authorized to work without visa sponsorship.",
    { explicitSponsoredFlag: true }
  );
  assert.equal(neg2.status, "rejected");

  const neg3 = analyzeVisaSponsorship("No H-1B sponsorship or transfers available.");
  assert.equal(neg3.status, "rejected");

  const unclear = analyzeVisaSponsorship("Building scalable TypeScript microservices in London.");
  assert.equal(unclear.status, "uncertain");
});

test("URL canonicalization, ATS detection, and custom source normalization work accurately", () => {
  const clean = canonicalizeJobUrl(
    "https://boards.greenhouse.io/acme/jobs/12345/?utm_source=linkedin&gh_src=abc#apply"
  );
  assert.equal(clean, "https://boards.greenhouse.io/acme/jobs/12345");
  assert.equal(canonicalizeJobUrl("javascript:alert(1)"), "");

  const key1 = buildJobCanonicalKey({
    applyUrl: "https://example.com/jobs/1?utm_medium=social",
    title: "Backend Dev",
    company: "Acme",
  });
  const key2 = buildJobCanonicalKey({
    applyUrl: "https://example.com/jobs/1/",
    title: "Backend Dev",
    company: "Acme",
  });
  assert.equal(key1, key2);

  const gh = detectAtsBoardApi("https://boards.greenhouse.io/stripe/jobs/999");
  assert.deepEqual(gh, {
    type: "greenhouse",
    slug: "stripe",
    apiUrl: "https://boards-api.greenhouse.io/v1/boards/stripe/jobs?content=true",
  });

  const lever = detectAtsBoardApi("https://jobs.lever.co/netlify");
  assert.equal(lever.type, "lever");
  assert.equal(lever.slug, "netlify");

  const ashby = detectAtsBoardApi("https://jobs.ashbyhq.com/linear");
  assert.equal(ashby.type, "ashby");
  assert.equal(ashby.slug, "linear");

  const socialHandle = normalizeCustomSourceInput("@VisaTechJobs");
  assert.equal(socialHandle.kind, "social");
  assert.equal(socialHandle.url, "https://x.com/VisaTechJobs");
});

test("extractJobPostingJsonLd and extractPageMetaDate parse HTML job pages safely", () => {
  const sampleHtml = `
    <html>
      <head>
        <meta property="article:published_time" content="2026-12-22T09:00:00Z" />
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "JobPosting",
            "title": "Platform Engineer",
            "datePosted": "2026-12-24",
            "hiringOrganization": { "@type": "Organization", "name": "NordicCloud" },
            "jobLocation": {
              "@type": "Place",
              "address": {
                "@type": "PostalAddress",
                "addressLocality": "Amsterdam",
                "addressCountry": "Netherlands"
              }
            },
            "description": "<p>Kubernetes role with <strong>visa sponsorship</strong> and relocation.</p>"
          }
        </script>
      </head>
      <body><time datetime="2020-01-01">Copyright</time></body>
    </html>
  `;

  const postings = extractJobPostingJsonLd(sampleHtml);
  assert.equal(postings.length, 1);
  assert.equal(postings[0].title, "Platform Engineer");
  assert.equal(postings[0].company, "NordicCloud");
  assert.equal(postings[0].datePosted, "2026-12-24");
  assert.equal(postings[0].location, "Amsterdam, Netherlands");
  assert.match(postings[0].description, /visa sponsorship/i);

  // Should prefer datePosted over arbitrary old <time>
  assert.equal(extractPageMetaDate(sampleHtml), "2026-12-24");
  assert.equal(stripHtmlToText("<p>Hello <b>World</b></p><script>bad()</script>"), "Hello World");
});

test("pruneExpiredJobs and mergeJobsList maintain <= 15-day deduplicated list", () => {
  const freshJob = {
    id: "job_1",
    canonicalKey: "url:https://example.com/1",
    title: "Staff Software Engineer",
    company: "TechCorp",
    postedAt: "2026-12-25T10:00:00.000Z",
    bookmarked: true,
  };
  const expiredJob = {
    id: "job_old",
    canonicalKey: "url:https://example.com/old",
    title: "Old Engineer",
    company: "LegacyCo",
    postedAt: "2026-12-01T10:00:00.000Z",
  };

  const { active, prunedCount } = pruneExpiredJobs([freshJob, expiredJob], NOW_MS, 15);
  assert.equal(prunedCount, 1);
  assert.equal(active.length, 1);
  assert.equal(active[0].id, "job_1");

  const updatedSameJob = {
    id: "job_dup",
    canonicalKey: "url:https://example.com/1",
    title: "Staff Software Engineer",
    company: "TechCorp",
    postedAt: "2026-12-26T10:00:00.000Z",
    bookmarked: false,
  };
  const secondFresh = {
    id: "job_2",
    canonicalKey: "url:https://example.com/2",
    title: "Cloud Security Engineer",
    company: "SecureIO",
    postedAt: "2026-12-27T12:00:00.000Z",
  };

  const merged = mergeJobsList([freshJob, expiredJob], [updatedSameJob, secondFresh], NOW_MS, 15);
  assert.equal(merged.jobs.length, 2);
  assert.equal(merged.newlyAdded.length, 1);
  assert.equal(merged.newlyAdded[0].id, "job_2");
  // Preserves bookmark on existing canonical job
  const preserved = merged.jobs.find((j) => j.canonicalKey === "url:https://example.com/1");
  assert.equal(preserved.bookmarked, true);
  // Sorted newest first
  assert.equal(merged.jobs[0].id, "job_2");
});

test("extractJsonPayload parses fenced and embedded JSON cleanly", () => {
  const fenced = "Here are the results:\n```json\n{\"jobs\": [{\"title\": \"SWE\"}]}\n```";
  assert.deepEqual(extractJsonPayload(fenced), { jobs: [{ title: "SWE" }] });

  const plain = '{"results":[{"candidateIndex":0,"isItRole":true}]}';
  assert.deepEqual(extractJsonPayload(plain), {
    results: [{ candidateIndex: 0, isItRole: true }],
  });

  assert.ok(DEFAULT_JOB_SOURCES.length >= 10);
});
