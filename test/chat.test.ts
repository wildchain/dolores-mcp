import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CatalogStore } from "../src/catalog-store.js";
import { createServer } from "../src/server.js";
import { VectorCache } from "../src/search-index.js";
import { buildBundle, ConceptEmbedder } from "./helpers.js";
import { localPlan, rank } from "../src/chat.js";
import { safeUrl, type Listing } from "../src/atlas.js";

const listing: Listing = {
  id: "search",
  provider: "Example",
  method: "GET",
  url: "https://example.com/search",
  description: "Web search",
  sources: ["MPP"],
  price: null,
  observation: null,
  usage: null,
  trust: null,
};

test("local followups preserve the task and reject unsupported image operations", () => {
  assert.equal(
    localPlan("Which has the most calls?", "web search").query,
    "web search",
  );
  assert.equal(
    rank(
      [{ ...listing, description: "Edit an image" }],
      "Generate an image",
      new Map(),
    ).length,
    0,
  );
  assert.equal(safeUrl("https://example.com/api?secret=x"), false);
});

test("chat MCP routes with simulated Fireworks responses, reports progress and falls back on failure", async (t) => {
  const old = process.env.FIREWORKS_API_KEY;
  process.env.FIREWORKS_API_KEY = "offline-fixture";
  t.after(() => {
    if (old === undefined) delete process.env.FIREWORKS_API_KEY;
    else process.env.FIREWORKS_API_KEY = old;
  });
  const store = new CatalogStore(
    {
      async load() {
        return {
          bundle: buildBundle(),
          source: "file" as const,
          generation_id: null,
          read_at: new Date().toISOString(),
        };
      },
      async close() {},
    },
    new ConceptEmbedder(),
    new VectorCache(null),
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createServer(store, {
    minRelevance: 0.2,
    atlas: {
      rows: [listing],
      summary: {
        total: 1,
        sources: { MPP: 1 },
        circleCaptured: null,
        mppCaptured: null,
      },
    },
  });
  await server.connect(b);
  const client = new Client({ name: "fixture", version: "1" });
  await client.connect(a);
  t.after(async () => {
    await client.close();
    await store.close();
  });
  const replies = [
    { intent: "search", query: "web search" },
    { order: [0], answer: "The web search endpoint matches." },
  ];
  const mock = t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, "https://api.fireworks.ai/inference/v1/chat/completions");
    return replies.length
      ? Response.json({
          model: "fixture-model",
          usage: { total_tokens: 42 },
          choices: [{ message: { content: JSON.stringify(replies.shift()) } }],
        })
      : new Response(null, { status: 402 });
  });
  const steps: number[] = [];
  async function ask(question = "web search") {
    const reply = await client.callTool(
      { name: "scout_chat", arguments: { question } },
      undefined,
      { onprogress: (p) => steps.push(p.progress) },
    );
    const data = JSON.parse((reply.content as { text: string }[])[0].text);
    assert.deepEqual(reply.structuredContent, data);
    assert.ok(!JSON.stringify(data.activity).includes("offline-fixture"));
    return data;
  }
  for (const greeting of [
    "hi",
    "Hi, Dolores!",
    "hello 👋",
    "help",
    "thanks",
    "which is cheapest?",
    "find an API",
    "tell me a joke",
  ]) {
    const response = await ask(greeting);
    assert.equal(response.kind, "conversation", greeting);
    assert.equal(response.activity.fireworks.status, "skipped");
    assert.equal(response.activity.fireworks.attempts, 0);
    assert.deepEqual(response.results, []);
  }
  assert.equal(mock.mock.callCount(), 0);
  assert.deepEqual(steps, []);
  const result = await ask();
  for (const agent of [result.agents.Scout, result.agents.Atlas]) {
    assert.ok(Number.isFinite(agent.ms) && agent.ms >= 0);
    assert.ok(agent.finding.length);
  }
  assert.equal(result.mode, "Fireworks");
  assert.equal(result.results[0].url, listing.url);
  assert.equal(mock.mock.callCount(), 2);
  assert.deepEqual(steps, [1, 2, 3, 4, 5]);
  const trace = result.activity;
  assert.deepEqual(
    trace.steps.map((s: { step: number }) => s.step),
    steps,
  );
  assert.equal(trace.fireworks.completed, 2);
  assert.equal(trace.fireworks.calls[0].tokens, 42);
  assert.equal(trace.fireworks.calls[1].stage, "comparison");
  assert.equal(trace.fireworks.calls[1].model, "fixture-model");
  assert.equal(trace.discovery.shortlisted, 1);
  assert.equal(trace.intelligence.ms, result.agents.Atlas.ms);
  const fallback = await ask();
  assert.equal(fallback.mode, "Local fallback");
  assert.equal(fallback.activity.fireworks.status, "fallback");
  assert.equal(
    fallback.activity.fireworks.calls[0].reason,
    "Fireworks HTTP 402",
  );
});

import {
  estimate,
  callCount,
  providerFilter,
  compareSummary,
} from "../src/compare.js";
test("direct provider refinement preserves web search and excludes aggregators and content retrieval", () => {
  const exa = { ...listing, provider: "Exa" };
  const aggregator = {
    ...listing,
    provider: "StableEnrich",
    url: "https://example.com/exa/search",
  };
  const contents = {
    ...exa,
    url: "https://example.com/contents",
    description: "Retrieve web page content",
  };
  for (const q of ["Only Exa", "by exa", "Find a web search API from Exa"]) {
    const f = providerFilter(q, "web search", [exa, aggregator, contents])!;
    assert.equal(f.accepts(aggregator), false);
    assert.equal(rank([exa, contents], f.query, new Map()).length, 1);
  }
});
test("reject tangential search, transaction and prediction operations", () => {
  for (const [query, path, description] of [
    ["web search", "news-ticker-summary", "News summary including web search"],
    ["Swap USDC to ETH", "stock-buy-tx", "Swap USDC for stocks"],
    ["prediction market odds", "wallet", "Smart wallet activity"],
  ]) {
    assert.equal(
      rank(
        [{ ...listing, url: "https://example.com/" + path, description }],
        query,
        new Map([[listing.id, 0.95]]),
      ).length,
      0,
    );
  }
});
test("calculate exact scoped estimates and decline unsupported units", () => {
  assert.equal(callCount("How much would 1,000 calls cost?"), 1000);
  assert.equal(callCount("1k requests"), 1000);
  const r = { ...listing, price: "0.007 USDC", billingUnit: "unknown" };
  assert.equal(estimate(r, 1000)?.conditional, true);
  assert.equal(
    estimate({ ...r, mppHint: "$0.007 – $0.015 per request" }, 1000)?.total,
    "$7–$15",
  );
  assert.equal(
    estimate({ ...r, mppHint: "$0.001 per content type per URL" }, 1000),
    null,
  );
  assert.equal(
    estimate({ ...r, price: "0.000013 USDC" }, 3000)?.total,
    "0.039 USDC",
  );
  assert.equal(estimate({ ...r, billingUnit: "minute" }, 1000), null);
  assert.equal(
    compareSummary([r, { ...r, price: "0.001 USD" }], 1000).lowest,
    null,
  );
});

import { budgetFor, recommend, requestExample } from "../src/decision.js";

test("budget fit separates exact, partial, over and incomparable rates", () => {
  const row = { ...listing, mppHint: "$0.007 – $0.015 per request" };
  const fit = (q: string, r: Listing = row) =>
    recommend([r], q, 1000)!.decision.options[0].fit;
  assert.equal(fit("$15"), "Within budget");
  assert.equal(fit("$10"), "May exceed budget");
  assert.equal(fit("$6.9999"), "Over budget");
  assert.equal(fit("10 USDC"), "Unverified");
  assert.equal(fit("$10", { ...listing, price: "0.001 USD" }), "Unverified");
  assert.equal(
    fit("$10", { ...listing, price: "0.001 USDC", billingUnit: "request" }),
    "Unverified",
  );
  assert.equal(
    fit("$10", { ...listing, mppHint: "$0.001 per URL" }),
    "Unverified",
  );
  assert.equal(budgetFor("Swap 100 USDC to ETH"), undefined);
  assert.deepEqual(budgetFor("budget $1,000.75"), {
    asset: "USD",
    amount: "1000.75",
  });
});
test("budget takes precedence over activity and only equivalent fits compete on usage", () => {
  const used = (calls30d: number, amount: string) => ({
    ...listing,
    id: String(calls30d),
    mppHint: "$" + amount + " per request",
    observation: {
      calls30d,
      payers30d: 1,
      lastCalledAt: null,
      observedAt: "2026-12-15",
      payees: [],
    },
  });
  const rows = [used(999, "0.02"), used(2, "0.001"), used(10, "0.005")];
  const result = recommend(
    rows,
    "$10 for 1000 calls. Prioritize proven usage",
    1000,
  )!;
  assert.deepEqual(
    result.results.map((r) => r.id),
    ["10", "2", "999"],
  );
  assert.equal(recommend(rows, "$10", 1000)!.results[0].id, "2");
  assert.match(recommend(rows, "$0", 1000)!.answer, /exceeds/);
  assert.equal(
    recommend([listing], "$10", 1000)!.decision.confidence,
    "Limited",
  );
});
test("request examples are declarations with no automatic invocation", () => {
  assert.doesNotMatch(requestExample(listing), /body:/);
  const example = requestExample({ ...listing, method: "POST" });
  assert.match(example, /body: JSON.stringify/);
  assert.match(example, /method: "POST"/);
  assert.equal(example.split("request(").length, 2);
});

test("a busier alternative with missing pricing is explained without implying it costs more", () => {
  const priced = {
    ...listing,
    mppHint: "$0.007 – $0.015 per request",
    provider: "Exa",
    observation: {
      calls30d: 23425,
      payers30d: 123,
      lastCalledAt: null,
      observedAt: "2026-12-15",
      payees: [],
    },
  };
  const rival = {
    ...priced,
    id: "other",
    provider: "StableEnrich",
    mppHint: undefined,
    observation: { ...priced.observation, calls30d: 38490 },
  };
  const d = recommend(
    [rival, priced],
    "$20 for 1,000 calls. Prioritize proven usage.",
    1000,
  )!.decision;
  assert.equal(d.options[0].fit, "Within budget");
  assert.match(
    d.tradeoff!,
    /StableEnrich.*38,490.*more than Exa.*verify a per-call price in USD/,
  );
  assert.equal(recommend([priced], "$10", 1000)!.decision.tradeoff, undefined);
});

test("structured tools support discovery, replay, comparison and inspection without inference", async (t) => {
  const store = new CatalogStore(
    {
      async load() {
        return {
          bundle: buildBundle(),
          source: "file" as const,
          generation_id: null,
          read_at: new Date().toISOString(),
        };
      },
      async close() {},
    },
    new ConceptEmbedder(),
    new VectorCache(null),
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createServer(store, {
    minRelevance: 0.2,
    atlas: {
      rows: [
        { ...listing, mppHint: "$0.007 – $0.015 per request" },
        {
          ...listing,
          id: "alt",
          protocolEvidence: [{ protocol: "x402", source: "Bazaar" }],
          offers: [
            {
              network: "eip155:8453",
              asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
              scheme: "exact",
              amount: "7000",
              payTo: "0x" + "a".repeat(40),
              maxTimeoutSeconds: 604900,
            },
          ],
          provider: "Other",
          url: "https://other.example/search",
          price: "0.001 USDC",
        },
      ],
      summary: {
        total: 2,
        sources: { MPP: 2 },
        circleCaptured: null,
        mppCaptured: null,
      },
    },
  });
  await server.connect(b);
  const client = new Client({ name: "structured", version: "1" });
  await client.connect(a);
  t.after(async () => {
    await client.close();
    await store.close();
  });
  const networkMock = t.mock.method(globalThis, "fetch", async () => {
    throw Error("Unexpected network request");
  });
  const { tools } = await client.listTools();
  assert.equal(tools.length, 17);
  async function call(name: string, args: Record<string, unknown>) {
    const tool = tools.find((t) => t.name === name);
    assert.ok(tool?.outputSchema);
    assert.equal(tool.annotations?.readOnlyHint, true);
    const response = await client.callTool({ name, arguments: args });
    assert.ok(!response.isError);
    const data = JSON.parse((response.content as { text: string }[])[0].text);
    assert.deepEqual(response.structuredContent, data);
    return data;
  }
  const input = { task: "web search", budget: 10, requests: 1000 };
  const partial = await call("recommend_endpoint", input);
  assert.equal(partial.recommendedId, null);
  assert.equal(partial.results[0].fit, "May exceed budget");
  const match = await call("recommend_endpoint", { ...input, budget: 20 });
  assert.equal(match.recommendedId, "search");
  const id = match.recommendedId;
  assert.equal(match.results[0].pricing.estimateSource, "mpp_amount_hint");
  assert.equal(match.decision.ranking.length, 2);
  assert.equal(match.decision.priorities[0], "budget_fit");
  assert.equal(
    (await call("recommend_endpoint", { ...input, protocol: "x402" })).results
      .length,
    1,
  );
  const payment = {
    id: "alt",
    network: "Base",
    asset: "USDC",
    requests: 1000,
    budget: 7,
    currency: "USDC",
  };
  const risk = await call("assess_payment_risk", payment);
  assert.equal(risk.budgetFit, true);
  assert.equal(risk.estimate.total, "7 USDC");
  assert.equal(risk.paymentAuthorized, false);
  assert.equal(risk.executionReadiness, "verification_required");
  assert.ok(
    risk.findings.some((f: { code: string }) => f.code === "long_timeout"),
  );
  assert.equal(
    (await call("assess_payment_risk", { ...payment, budget: 6 })).budgetFit,
    false,
  );
  assert.equal(
    (await call("assess_payment_risk", { ...payment, currency: "USD" }))
      .budgetFit,
    null,
  );
  assert.equal(
    (await call("get_protocol_compatibility", { id })).protocols.classification,
    "unknown",
  );
  const disabled = await client.callTool({
    name: "preflight_endpoint",
    arguments: { id, confirmLiveRequest: false },
  });
  assert.equal(disabled.isError, true);
  const asset = "0x" + "a".repeat(40),
    payTo = "0x" + "b".repeat(40),
    network = "eip155:8453";
  const terms = { asset, payTo, network, maxTimeoutSeconds: 60 };
  const checked = await call("validate_payment_requirements", {
    id,
    policy: { ...terms, maxAmountAtomic: "100" },
    challenge: {
      x402Version: 2,
      resource: { url: listing.url },
      accepts: [{ ...terms, amount: "100", scheme: "exact" }],
    },
  });
  assert.deepEqual(checked.matchingIndexes, [0]);
  assert.equal(checked.paymentAuthorized, false);
  assert.deepEqual(
    (await call("explain_recommendation", match.replay)).decision,
    match.decision,
  );
  assert.equal(
    (await call("compare_endpoints", { ids: [id, "alt"], requests: 1000 }))
      .results.length,
    2,
  );
  assert.equal(
    (await call("estimate_cost", { id, requests: 1000 })).estimate.total,
    "$7–$15",
  );
  assert.equal((await call("get_usage_intelligence", { id })).calls30d, null);
  assert.deepEqual(
    (await call("get_payment_details", { id })).advertisedRecipients,
    [],
  );
  assert.match(
    (await call("get_integration_example", { id })).code,
    /example.com\/search/,
  );
  for (const ids of [
    [id, id],
    [id, "unknown"],
  ]) {
    const bad = await client.callTool({
      name: "compare_endpoints",
      arguments: { ids, requests: 1000 },
    });
    assert.equal(bad.isError, true);
  }
  assert.equal(networkMock.mock.callCount(), 0);
});
