/**
 * Test fixtures: a small published bundle and a deterministic stand-in embedder.
 */
import { createHash, randomUUID } from "node:crypto";
import { normalize, type Embedder } from "../src/embeddings.js";
import { DIMENSIONS, type Bundle } from "../src/model.js";

/**
 * Not a language model. Maps words to a few shared concepts so that, for
 * example, "exchange" and "swap" land near each other. Enough to test the
 * search pipeline without downloading a model.
 */
const CONCEPTS: Record<string, string> = {
  swap: "trade", exchange: "trade", dex: "trade", trade: "trade", convert: "trade",
  odds: "prediction", prediction: "prediction", betting: "prediction", forecast: "prediction",
  search: "search", web: "search", news: "search", results: "search",
  restaurant: "booking", table: "booking", dining: "booking", reserve: "booking", reservation: "booking",
  token: "crypto", tokens: "crypto", crypto: "crypto", coin: "crypto",
};

export class ConceptEmbedder implements Embedder {
  readonly id = "test:concepts-v1";
  calls = 0;
  embedded = 0;

  async embed(texts: string[]): Promise<Float32Array[]> {
    this.calls++;
    this.embedded += texts.length;
    return texts.map((t) => {
      const v = new Float32Array(64);
      for (const word of t.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2)) {
        const concept = CONCEPTS[word];
        const keys = concept ? [`c:${concept}`, `c:${concept}`, `w:${word}`] : [`w:${word}`];
        for (const k of keys) v[createHash("sha1").update(k).digest().readUInt8(0) % 64] += 1;
      }
      return normalize(v);
    });
  }
}

const NOW = Date.now();
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const HOUR = 3_600_000;

export interface FixtureEntry {
  name: string;
  provider: string;
  description: string;
  category: string;
  networks: string[];
  price?: string;
  assessment?: { state: string; failed?: string[]; expired?: boolean };
  tier?: boolean;
}

export const FIXTURE: FixtureEntry[] = [
  {
    name: "Polymarket markets",
    provider: "BlockRun.AI",
    description: "Query Polymarket prediction markets with current odds, filtering and sorting",
    category: "markets",
    networks: ["eip155:8453"],
    price: "0.001",
    assessment: { state: "assessed" },
    tier: true,
  },
  {
    name: "Kalshi odds feed",
    provider: "OddsCo",
    description: "Live prediction market odds and prices for event contracts",
    category: "markets",
    networks: ["eip155:8453", "solana:mainnet"],
    price: "0.0005",
    assessment: { state: "assessed", failed: ["delivery"] },
  },
  {
    name: "DEX swap quote",
    provider: "SwapCo",
    description: "Get a quote and route to swap one token for another on a decentralized exchange",
    category: "markets",
    networks: ["eip155:8453"],
    price: "0.002",
  },
  {
    name: "Exa search",
    provider: "Exa",
    description: "Search the web and return ranked results for AI agents",
    category: "search",
    networks: ["eip155:8453"],
    price: "0.007",
    assessment: { state: "assessed" },
  },
  {
    name: "Table booking",
    provider: "Agentic Reservations",
    description: "Reserve a table at a restaurant for a given time and party size",
    category: "travel",
    networks: ["eip155:8453"],
  },
  {
    name: "Stale odds mirror",
    provider: "MirrorCo",
    description: "Prediction market odds mirrored from several venues",
    category: "markets",
    networks: ["eip155:8453"],
    price: "0.0001",
    assessment: { state: "assessed", expired: true },
  },
];

export interface Lineage {
  entry_id: string;
  provider_id: string;
  service_id: string;
  endpoint_id: string;
  endpoint_version_id: string;
  listing_id: string;
  listing_version_id: string;
  marketplace_id: string;
}

export function lineage(): Lineage {
  return {
    entry_id: randomUUID(),
    provider_id: randomUUID(),
    service_id: randomUUID(),
    endpoint_id: randomUUID(),
    endpoint_version_id: randomUUID(),
    listing_id: randomUUID(),
    listing_version_id: randomUUID(),
    marketplace_id: randomUUID(),
  };
}

/** Builds a published bundle for the fixture entries, one lineage each. */
export function buildBundle(items: FixtureEntry[] = FIXTURE, ids: Lineage[] = items.map(() => lineage())): Bundle {
  const entries: Bundle["entries"] = [];
  const assessments: Bundle["assessments"] = [];
  const prices: Bundle["advertised_prices"] = [];
  const evidence: Bundle["evidence"] = [];
  items.forEach((f, i) => {
    const id = ids[i];
    const ref = {
      entry_id: id.entry_id,
      entry_revision: "1",
      endpoint_version_id: id.endpoint_version_id,
      listing_version_id: id.listing_version_id,
    };
    const assessmentId = f.assessment ? randomUUID() : null;
    const priceId = f.price ? randomUUID() : null;
    entries.push({
      entry_id: id.entry_id,
      entry_revision: "1",
      provider: { provider_id: id.provider_id, name: f.provider, identity_state: "source_reported", identity_evidence_refs: [] },
      service: { service_id: id.service_id, name: f.name },
      endpoint: {
        endpoint_id: id.endpoint_id,
        endpoint_version_id: id.endpoint_version_id,
        method: "GET",
        url: `https://api.example.test/${i}`,
        verification_class: "unknown",
      },
      listing: {
        listing_id: id.listing_id,
        listing_version_id: id.listing_version_id,
        marketplace_id: id.marketplace_id,
        marketplace_name: "Circle Agent Marketplace",
        source_url: null,
      },
      description: f.description,
      category_id: f.category,
      capability_ids: [],
      protocol_ids: ["x402"],
      network_ids: f.networks,
      source_metadata: null,
      assessment_state: f.assessment ? f.assessment.state : "not_assessed",
      tier: f.tier
        ? { id: "verified", label: "Verified", policy_id: "tier-policy", policy_version: "1", awarded_at: iso(-HOUR), valid_until: iso(HOUR) }
        : null,
      latest_measurement_at: f.assessment ? iso(-HOUR) : null,
      assessment_ref: assessmentId,
      price_ref: priceId,
    });
    if (f.assessment && assessmentId) {
      const failed = new Set(f.assessment.failed ?? []);
      assessments.push({
        ...ref,
        assessment_id: assessmentId,
        state: f.assessment.state,
        valid_until: f.assessment.expired ? iso(-60_000) : iso(HOUR),
        dimensions: Object.fromEntries(
          DIMENSIONS.map((d) => [
            d,
            {
              status: ["identity", "correctness"].includes(d) ? "not_assessed" : failed.has(d) ? "failed" : "passed",
              valid_until: iso(HOUR),
              reason_codes: [],
              evidence_refs: [],
            },
          ]),
        ) as Bundle["assessments"][number]["dimensions"],
        metrics: [{ id: "delivery_success_rate", state: "available", value: failed.has("delivery") ? 0.6 : 0.99, unit: "ratio", valid_until: iso(HOUR), sample_count: 40 }],
        limitations: [],
      });
    }
    if (f.price && priceId) {
      prices.push({
        ...ref,
        advertised_price_id: priceId,
        kind: "fixed",
        amount: f.price,
        currency: "USDC",
        asset_id: null,
        network_id: "eip155:8453",
        billing_unit: "request",
        billing_unit_label: null,
        valid_until: iso(HOUR),
        state: "available",
      });
    }
  });
  return {
    metadata: {
      data_mode: "live",
      categories: [
        { id: "markets", label: "Crypto and markets" },
        { id: "search", label: "Web search" },
        { id: "travel", label: "Travel and shopping" },
      ],
      capabilities: [],
      protocols: [{ id: "x402", label: "x402" }],
      networks: [
        { id: "eip155:8453", label: "Base" },
        { id: "solana:mainnet", label: "Solana" },
      ],
      tiers: [{ id: "verified", label: "Verified", policy_id: "tier-policy", policy_version: "1", description: "Passed reviewed checks." }],
      generated_at: iso(-HOUR),
    },
    as_of: iso(-HOUR),
    entries,
    assessments,
    advertised_prices: prices,
    evidence,
  };
}
