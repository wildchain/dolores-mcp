import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CatalogStore } from "../src/catalog-store.js";
import { applyEffectiveState } from "../src/effective.js";
import { pickBest } from "../src/rank.js";
import { trustOf } from "../src/trust.js";
import { applyDemoAssessments, DEMO_LIMITATION } from "../src/demo.js";
import { projectionsFor } from "../src/effective.js";
import { documentText, SearchIndex, VectorCache } from "../src/search-index.js";
import { createServer } from "../src/server.js";
import type { CatalogSource } from "../src/sources.js";
import type { Bundle } from "../src/model.js";
import { buildBundle, ConceptEmbedder, FIXTURE, lineage } from "./helpers.js";

const MIN = 0.2;

function effectiveBundle(): Bundle {
  const b = buildBundle();
  applyEffectiveState(b, Date.now());
  return b;
}

const byName = (b: Bundle, name: string) => b.entries.find((e) => e.service.name === name)!;

describe("read-time expiry", () => {
  it("marks an expired assessment stale and drops its tier", () => {
    const b = effectiveBundle();
    assert.equal(byName(b, "Stale odds mirror").assessment_state, "stale");
    assert.equal(byName(b, "Polymarket markets").assessment_state, "assessed");
    assert.equal(byName(b, "Polymarket markets").tier?.label, "Verified");
  });

  it("drops an expired tier even when the assessment is current", () => {
    const b = buildBundle();
    byName(b, "Polymarket markets").tier!.valid_until = new Date(Date.now() - 1000).toISOString();
    applyEffectiveState(b, Date.now());
    assert.equal(byName(b, "Polymarket markets").tier, null);
  });
});

describe("search index", () => {
  it("never puts URLs in the embedded text", () => {
    const b = buildBundle();
    for (const e of b.entries) assert.ok(!documentText(e, b.metadata).includes("https://"));
  });

  it("finds endpoints by meaning, not just shared words", async () => {
    const b = effectiveBundle();
    const index = await SearchIndex.build(b, new ConceptEmbedder(), new VectorCache(null));
    const hits = await index.search("exchange crypto coins", { limit: 3, minRelevance: MIN });
    assert.equal(hits[0].entry.service.name, "DEX swap quote");
  });

  it("re-embeds only entries whose text changed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dolores-mcp-"));
    const path = join(dir, "vectors.json");
    const embedder = new ConceptEmbedder();
    await SearchIndex.build(buildBundle(), embedder, new VectorCache(path));
    assert.equal(embedder.embedded, FIXTURE.length);

    const changed = buildBundle();
    changed.entries[0].description = "A new description for this endpoint";
    const second = new ConceptEmbedder();
    await SearchIndex.build(changed, second, new VectorCache(path));
    assert.equal(second.embedded, 1);
  });
});

describe("best endpoint", () => {
  async function best(task: string, options = {}) {
    const b = effectiveBundle();
    const index = await SearchIndex.build(b, new ConceptEmbedder(), new VectorCache(null));
    return pickBest(b, await index.search(task, { limit: 25, minRelevance: MIN }), options);
  }

  it("recommends the highest trust score among relevant ones", async () => {
    const r = await best("prediction market odds");
    assert.equal(r.status, "recommended");
    assert.equal(r.recommendation?.hit.entry.service.name, "Polymarket markets");
    // A failed delivery check ranks below a clean assessment, whatever the price.
    assert.equal(r.alternatives[0]?.hit.entry.service.name, "Kalshi odds feed");
  });

  it("never compares a stale assessment", async () => {
    const r = await best("prediction market odds");
    const names = [r.recommendation, ...r.alternatives].map((c) => c?.hit.entry.service.name);
    assert.ok(!names.includes("Stale odds mirror"));
    assert.ok(r.notes.some((n) => n.includes("no trust score yet")));
  });

  it("applies a price limit and excludes unpriced endpoints", async () => {
    const r = await best("prediction market odds", { maxPrice: 0.0008 });
    assert.equal(r.recommendation?.hit.entry.service.name, "Kalshi odds feed");
    assert.ok(r.excluded >= 1);
  });

  it("makes no recommendation when nothing relevant is assessed", async () => {
    const r = await best("swap one token for another");
    assert.equal(r.status, "not_assessed");
    assert.equal(r.recommendation, null);
    assert.equal(r.alternatives[0]?.hit.entry.service.name, "DEX swap quote");
  });

  it("reports no match for an unrelated task", async () => {
    const r = await best("knit a wool scarf pattern");
    assert.equal(r.status, "no_match");
  });
});

describe("MCP tools", () => {
  class InlineSource implements CatalogSource {
    async load() {
      return { bundle: buildBundle(), generation_id: "00000000-0000-7000-8000-000000000001", read_at: new Date().toISOString(), source: "file" as const };
    }
    async close() {}
  }

  async function connect() {
    const store = new CatalogStore(new InlineSource(), new ConceptEmbedder(), new VectorCache(null));
    // InlineSource skips expiry; apply it the way real sources do.
    const loaded = await store.refresh();
    applyEffectiveState(loaded.snapshot.bundle, Date.now());
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(store, { minRelevance: MIN }).connect(b);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(a);
    return client;
  }
  const json = (res: unknown) => JSON.parse((res as { content: { text: string }[] }).content[0].text);

  it("exposes four read-only tools", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["catalog_info", "find_best_endpoint", "find_endpoints", "get_endpoint"]);
    for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true);
  });

  it("find_endpoints states coverage and assessment for each result", async () => {
    const client = await connect();
    const out = json(await client.callTool({ name: "find_endpoints", arguments: { query: "search the web for news" } }));
    assert.equal(out.coverage.published_entries, FIXTURE.length);
    assert.equal(out.results[0].service, "Exa search");
    assert.equal(out.results[0].trust.assessment_state, "assessed");
    assert.equal(out.results[0].trust.score, 91);
    assert.equal(out.results[0].advertised_price.amount, "0.007");
  });

  it("find_endpoints filters by network", async () => {
    const client = await connect();
    const out = json(await client.callTool({ name: "find_endpoints", arguments: { query: "prediction odds", network: "solana:mainnet" } }));
    assert.deepEqual(out.results.map((r: { service: string }) => r.service), ["Kalshi odds feed"]);
  });

  it("find_best_endpoint recommends from evidence", async () => {
    const client = await connect();
    const out = json(await client.callTool({ name: "find_best_endpoint", arguments: { task: "prediction market odds" } }));
    assert.equal(out.status, "recommended");
    assert.equal(out.recommendation.service, "Polymarket markets");
    assert.equal(out.recommendation.trust.score, 96);
    assert.equal(out.recommendation.trust.checks_failed, 0);
  });

  it("get_endpoint returns the assessment and price, and errors on unknown ids", async () => {
    const client = await connect();
    const found = json(await client.callTool({ name: "find_endpoints", arguments: { query: "restaurant table" } }));
    const detail = json(await client.callTool({ name: "get_endpoint", arguments: { entry_id: found.results[0].entry_id } }));
    assert.equal(detail.entry.service, "Table booking");
    assert.equal(detail.assessment, null);
    const missing = await client.callTool({ name: "get_endpoint", arguments: { entry_id: "00000000-0000-7000-8000-00000000dead" } });
    assert.equal(missing.isError, true);
  });

  it("catalog_info lists categories with counts", async () => {
    const client = await connect();
    const out = json(await client.callTool({ name: "catalog_info", arguments: {} }));
    assert.equal(out.categories.find((c: { id: string }) => c.id === "markets").entries, 4);
    assert.equal(out.search_model, "test:concepts-v1");
  });
});

describe("trust score", () => {
  const b = effectiveBundle();
  const trust = (name: string) => {
    const e = byName(b, name);
    return trustOf(e, projectionsFor(b, e).assessment);
  };

  it("follows trust-v1: checks, delivery, coverage, tier", () => {
    // 5 of 5 decided checks passed, 0.99 delivery, 5 of 7 decided, tier held.
    assert.equal(trust("Polymarket markets").score, 96);
    // Same evidence without a tier.
    assert.equal(trust("Exa search").score, 91);
    // 4 passed, 1 failed (delivery), 0.6 delivery rate.
    assert.equal(trust("Kalshi odds feed").score, 66);
  });

  it("gives no score without a current assessment", () => {
    assert.equal(trust("DEX swap quote").score, null);
    assert.equal(trust("Stale odds mirror").score, null);
    assert.equal(trust("Stale odds mirror").assessment_state, "stale");
  });
});

describe("demo assessments", () => {
  it("are deterministic, labelled, and never replace real assessments", () => {
    const a = effectiveBundle();
    const realBefore = a.assessments.length;
    const added = applyDemoAssessments(a, Date.now());
    // Each unassessed entry is either left alone or gets a labelled demo assessment.
    for (const name of ["DEX swap quote", "Table booking"]) {
      const e = byName(a, name);
      if (e.assessment_ref) {
        const as = a.assessments.find((x) => x.assessment_id === e.assessment_ref)!;
        assert.equal((as as { demo?: boolean }).demo, true);
        assert.ok(as.limitations.includes(DEMO_LIMITATION));
        assert.equal(trustOf(e, as).demo, true);
      }
    }
    assert.equal(a.assessments.length, realBefore + added);
    // Real assessments keep their ids and states.
    assert.equal(byName(a, "Polymarket markets").assessment_state, "assessed");
    assert.ok(!byName(a, "Polymarket markets").assessment_ref!.startsWith("demo-"));
    // Stale real assessment is not overwritten by a demo one.
    assert.equal(byName(a, "Stale odds mirror").assessment_state, "stale");
  });

  it("gives the same entry the same demo result every time", () => {
    const ids = lineage();
    const one = buildBundle([FIXTURE[2]], [ids]);
    const two = buildBundle([FIXTURE[2]], [ids]);
    applyDemoAssessments(one, Date.now());
    applyDemoAssessments(two, Date.now());
    assert.deepEqual(
      one.assessments.map((x) => [x.state, x.dimensions.delivery.status, x.metrics[0]?.value]),
      two.assessments.map((x) => [x.state, x.dimensions.delivery.status, x.metrics[0]?.value]),
    );
  });
});
