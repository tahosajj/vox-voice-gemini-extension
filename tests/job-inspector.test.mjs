import test from "node:test";
import assert from "node:assert/strict";

// Mock chrome.storage.local in memory before importing job-inspector
const memoryStore = {};
globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        if (typeof keys === "string") {
          return { [keys]: memoryStore[keys] };
        }
        const out = {};
        for (const k of Array.isArray(keys) ? keys : []) {
          out[k] = memoryStore[k];
        }
        return out;
      },
      async set(obj) {
        Object.assign(memoryStore, obj);
      },
    },
  },
};

const { runAutonomousJobInspection } = await import("../job-inspector.js");

test("runAutonomousJobInspection inspects feeds + Gemini search + live URLs and strictly enforces IT, Visa, and <=15d", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const twoDaysAgoSec = nowSec - 2 * 86400;
  const twentyDaysAgoSec = nowSec - 20 * 86400;
  const threeDaysAgoIso = new Date(Date.now() - 3 * 86400 * 1000).toISOString().slice(0, 10);
  const twentyFiveDaysAgoIso = new Date(Date.now() - 25 * 86400 * 1000).toISOString().slice(0, 10);

  const origFetch = globalThis.fetch;

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);

    // 1. Arbeitnow feed mock: 1 valid IT visa job, 1 stale (>15d), 1 non-IT
    if (u.startsWith("https://www.arbeitnow.com/api/job-board-api")) {
      return new Response(
        JSON.stringify({
          data: [
            {
              slug: "backend-go",
              company_name: "BerlinCloud",
              title: "Senior Go Backend Engineer",
              description: "<p>Microservices in Go and Kubernetes. Full EU Blue Card visa sponsorship provided.</p>",
              remote: false,
              url: "https://example.org/jobs/go-backend",
              tags: ["Go", "Kubernetes"],
              location: "Berlin, Germany",
              created_at: twoDaysAgoSec,
              visa_sponsorship: true,
            },
            {
              slug: "stale-role",
              company_name: "OldTech",
              title: "React Developer",
              description: "<p>Visa sponsorship available</p>",
              remote: false,
              url: "https://example.org/jobs/stale",
              tags: ["React"],
              location: "Munich, Germany",
              created_at: twentyDaysAgoSec,
              visa_sponsorship: true,
            },
            {
              slug: "nurse-role",
              company_name: "CareClinic",
              title: "Registered Nurse",
              description: "<p>Visa sponsorship provided for ICU nurses.</p>",
              remote: false,
              url: "https://example.org/jobs/nurse",
              tags: [],
              location: "Berlin, Germany",
              created_at: twoDaysAgoSec,
              visa_sponsorship: true,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // 2. Gemini Interactions API mock (non-streaming batch verifier + SSE grounded search)
    if (u.startsWith("https://generativelanguage.googleapis.com/v1/interactions")) {
      const body = JSON.parse(opts.body || "{}");

      // Grounded search mission (streaming SSE)
      if (body.stream && Array.isArray(body.tools)) {
        const discovered = {
          jobs: [
            {
              title: "Site Reliability Engineer",
              company: "AmsterdamScale",
              location: "Amsterdam, Netherlands",
              country: "Netherlands",
              remoteType: "hybrid",
              itCategory: "DevOps / Cloud / SRE",
              visaTypes: ["Visa Sponsorship"],
              visaEvidence: "We offer full relocation and visa sponsorship to the Netherlands.",
              postedDate: threeDaysAgoIso,
              applyUrl: "https://boards.greenhouse.io/amsterdamscale/jobs/111",
              sourcePlatform: "Greenhouse",
              summary: "SRE managing Kubernetes clusters with relocation & visa sponsorship.",
              tags: ["Kubernetes", "Terraform"],
            },
            {
              // Sneaky job where search snippet looked fine, but live page reveals >25d stale date!
              title: "Data Engineer",
              company: "SneakyStale",
              location: "London, UK",
              country: "UK",
              remoteType: "onsite",
              itCategory: "AI / ML & Data",
              visaTypes: ["UK Skilled Worker"],
              visaEvidence: "Skilled Worker visa sponsorship available.",
              postedDate: threeDaysAgoIso,
              applyUrl: "https://example.org/jobs/sneaky-stale",
              sourcePlatform: "Portal",
              summary: "Data pipeline role.",
            },
            {
              // Sneaky job where live page says "unable to sponsor visas"
              title: "Java Developer",
              company: "SneakyNoVisa",
              location: "London, UK",
              country: "UK",
              remoteType: "onsite",
              itCategory: "Backend / Full-Stack",
              visaTypes: ["Visa Sponsorship"],
              visaEvidence: "Visa sponsorship discussed.",
              postedDate: threeDaysAgoIso,
              applyUrl: "https://example.org/jobs/sneaky-no-visa",
              sourcePlatform: "Portal",
              summary: "Java backend role.",
            },
          ],
        };

        const sse = [
          `event: interaction.created\ndata: ${JSON.stringify({
            event_type: "interaction.created",
            interaction: { id: "int_search_1", status: "in_progress" },
          })}\n\n`,
          `event: step.delta\ndata: ${JSON.stringify({
            event_type: "step.delta",
            index: 0,
            delta: {
              type: "google_search_call",
              arguments: { queries: ['site:boards.greenhouse.io "visa sponsorship" SRE'] },
            },
          })}\n\n`,
          `event: step.delta\ndata: ${JSON.stringify({
            event_type: "step.delta",
            index: 1,
            delta: { type: "text", text: JSON.stringify(discovered) },
          })}\n\n`,
          `event: interaction.completed\ndata: ${JSON.stringify({
            event_type: "interaction.completed",
            interaction: { id: "int_search_1", status: "completed" },
          })}\n\n`,
        ].join("");

        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }

      // Batch AI verifier (non-streaming JSON)
      return new Response(
        JSON.stringify({
          steps: [
            {
              type: "model_output",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    results: [
                      {
                        candidateIndex: 0,
                        isItRole: true,
                        offersVisaSponsorship: true,
                        itCategory: "Backend / Full-Stack",
                        title: "Senior Go Backend Engineer",
                        company: "BerlinCloud",
                        country: "Germany",
                        remoteType: "onsite",
                        visaTypes: ["EU Blue Card", "Visa Sponsorship"],
                        visaEvidence: "Full EU Blue Card visa sponsorship provided along with relocation support.",
                        summary: "Senior Go microservices engineer in Berlin with EU Blue Card sponsorship.",
                        tags: ["Go", "Kubernetes"],
                      },
                    ],
                  }),
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // 3. Live page re-verification URLs
    if (u === "https://boards.greenhouse.io/amsterdamscale/jobs/111") {
      return new Response(
        `<script type="application/ld+json">${JSON.stringify({
          "@type": "JobPosting",
          title: "Site Reliability Engineer",
          datePosted: threeDaysAgoIso,
          description: "Full relocation and visa sponsorship provided.",
        })}</script>`,
        { status: 200, headers: { "Content-Type": "text/html" } }
      );
    }

    if (u === "https://example.org/jobs/sneaky-stale") {
      return new Response(
        `<script type="application/ld+json">${JSON.stringify({
          "@type": "JobPosting",
          title: "Data Engineer",
          datePosted: twentyFiveDaysAgoIso,
          description: "Skilled Worker visa sponsorship available.",
        })}</script>`,
        { status: 200, headers: { "Content-Type": "text/html" } }
      );
    }

    if (u === "https://example.org/jobs/sneaky-no-visa") {
      return new Response(
        `<html><body><h1>Java Developer</h1><p>Unfortunately we are unable to sponsor visas for this role.</p></body></html>`,
        { status: 200, headers: { "Content-Type": "text/html" } }
      );
    }

    return new Response("Not Found", { status: 404 });
  };

  try {
    const incrementalUpdates = [];
    const logs = [];

    const result = await runAutonomousJobInspection({
      apiKey: "AIza_test_key",
      model: "gemini-helium",
      filters: {
        maxAgeDays: 15,
        enabledSourceIds: ["arbeitnow", "ats_boards"],
      },
      onJobsUpdated: ({ jobs, newlyAdded, sourceName }) => {
        incrementalUpdates.push({ count: jobs.length, added: newlyAdded.length, sourceName });
      },
      onLog: (entry) => logs.push(entry),
    });

    // Should keep ONLY:
    // 1) BerlinCloud Go Backend Engineer (from Arbeitnow)
    // 2) AmsterdamScale Site Reliability Engineer (from Greenhouse grounded search + live JSON-LD verification)
    // And REJECT stale-role (>15d), nurse-role (non-IT), sneaky-stale (live JSON-LD >15d), sneaky-no-visa (live page negative clause)!
    assert.equal(result.discoveredJobs.length, 2);
    const titles = result.discoveredJobs.map((j) => j.title).sort();
    assert.deepEqual(titles, [
      "Senior Go Backend Engineer",
      "Site Reliability Engineer",
    ]);

    const sre = result.discoveredJobs.find((j) => j.title === "Site Reliability Engineer");
    assert.equal(sre.verifiedBy, "search+live-page");
    assert.ok(incrementalUpdates.length >= 2);
    assert.ok(logs.some((l) => l.message.includes("Searching:")));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("streamChatInteraction handles multi-turn SSE function_call and function_result streaming", async () => {
  const { streamChatInteraction } = await import("../gemini-client.js");
  const origFetch = globalThis.fetch;
  let turn = 0;

  globalThis.fetch = async (url, opts = {}) => {
    turn++;
    const body = JSON.parse(opts.body || "{}");

    if (turn === 1) {
      assert.ok(Array.isArray(body.tools) && body.tools.length === 1);
      const sse1 = [
        `event: interaction.created\ndata: ${JSON.stringify({
          event_type: "interaction.created",
          interaction: { id: "int_turn_1", status: "in_progress" },
        })}\n\n`,
        `event: step.start\ndata: ${JSON.stringify({
          event_type: "step.start",
          index: 0,
          step: { type: "function_call", id: "fc_1", name: "get_saved_visa_jobs", arguments: {} },
        })}\n\n`,
        `event: step.delta\ndata: ${JSON.stringify({
          event_type: "step.delta",
          index: 0,
          delta: { type: "arguments_delta", arguments: '{"countryFilter":"Germany"}' },
        })}\n\n`,
        `event: interaction.completed\ndata: ${JSON.stringify({
          event_type: "interaction.completed",
          interaction: { id: "int_turn_1", status: "requires_action" },
        })}\n\n`,
      ].join("");

      return new Response(sse1, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }

    assert.equal(body.previous_interaction_id, "int_turn_1");
    assert.ok(Array.isArray(body.tools) && body.tools.length === 1);
    assert.equal(body.input[0].type, "function_result");
    assert.equal(body.input[0].call_id, "fc_1");

    const sse2 = [
      `event: interaction.created\ndata: ${JSON.stringify({
        event_type: "interaction.created",
        interaction: { id: "int_turn_2", status: "in_progress" },
      })}\n\n`,
      `event: step.delta\ndata: ${JSON.stringify({
        event_type: "step.delta",
        index: 0,
        delta: { type: "text", text: "Found 1 verified IT job in Germany." },
      })}\n\n`,
      `event: interaction.completed\ndata: ${JSON.stringify({
        event_type: "interaction.completed",
        interaction: { id: "int_turn_2", status: "completed", usage: { total_tokens: 42 } },
      })}\n\n`,
    ].join("");

    return new Response(sse2, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  };

  try {
    let streamedText = "";
    let finalCompletion = null;
    const toolCallsObserved = [];

    const res = await streamChatInteraction({
      apiKey: "AIza_test",
      model: "gemini-helium",
      inputContent: "Show saved visa jobs in Germany",
      tools: [
        {
          type: "function",
          name: "get_saved_visa_jobs",
          description: "Get saved jobs",
          parameters: { type: "object", properties: { countryFilter: { type: "string" } } },
        },
      ],
      toolExecutors: {
        get_saved_visa_jobs: async (args) => {
          toolCallsObserved.push(args);
          return { jobs: [{ title: "Go Engineer", company: "BerlinCloud" }] };
        },
      },
      onTextDelta: (d) => {
        streamedText += d;
      },
      onCompleted: (info) => {
        finalCompletion = info;
      },
    });

    assert.equal(turn, 2);
    assert.deepEqual(toolCallsObserved, [{ countryFilter: "Germany" }]);
    assert.equal(streamedText, "Found 1 verified IT job in Germany.");
    assert.equal(finalCompletion?.interactionId, "int_turn_2");
    assert.equal(res.status, "completed");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("runAutonomousJobInspection scans live public feeds strictly even without a Gemini API key", async () => {
  const origFetch = globalThis.fetch;
  const nowSec = Math.floor(Date.now() / 1000) - 86400;

  globalThis.fetch = async (url) => {
    if (String(url).startsWith("https://www.arbeitnow.com/api/job-board-api")) {
      return new Response(
        JSON.stringify({
          data: [
            {
              slug: "cloud-sec-nl",
              company_name: "NetherSec",
              title: "Cloud Security Engineer",
              description: "<p>Kubernetes & AWS security role. Visa sponsorship provided for EU relocation.</p>",
              remote: false,
              url: "https://example.org/jobs/cloud-sec-nl",
              tags: ["AWS", "Security"],
              location: "Utrecht, Netherlands",
              created_at: nowSec,
              visa_sponsorship: true,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const res = await runAutonomousJobInspection({
      apiKey: "",
      filters: { maxAgeDays: 15, enabledSourceIds: ["arbeitnow", "ats_boards"] },
    });
    assert.equal(res.discoveredJobs.length, 1);
    assert.equal(res.discoveredJobs[0].title, "Cloud Security Engineer");
    assert.equal(res.discoveredJobs[0].sourceName, "Arbeitnow");
  } finally {
    globalThis.fetch = origFetch;
  }
});


