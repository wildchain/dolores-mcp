/**
 * "Best endpoint": the relevant endpoint with the highest trust score.
 *
 * Only endpoints relevant to the task are candidates, and only those with a
 * trust score (a current published assessment) are compared. When none has
 * one, nothing is recommended. Order: trust score, then relevance, then lower
 * advertised price (same currency only).
 */
import { projectionsFor } from "./effective.js";
import type { AdvertisedPrice, Bundle } from "./model.js";
import type { SearchHit } from "./search-index.js";
import { trustOf, type Trust } from "./trust.js";

/**
 * Candidates must reach this share of the top hit's relevance. A ratio, not a
 * fixed gap, because similarity scales differ between embedding models.
 */
export const RELEVANCE_RATIO = 0.75;

export interface PriceView {
  amount: string | null;
  currency: string | null;
  billing_unit: string;
  state: string;
}

export function priceOf(price: AdvertisedPrice | null): PriceView | null {
  if (!price) return null;
  return { amount: price.amount ?? null, currency: price.currency ?? null, billing_unit: price.billing_unit, state: price.state };
}

function numericPrice(p: PriceView | null): number | null {
  if (!p || p.state !== "available" || p.amount == null) return null;
  const n = Number(p.amount);
  return Number.isFinite(n) ? n : null;
}

export interface Candidate {
  hit: SearchHit;
  trust: Trust;
  price: PriceView | null;
}

export interface BestOptions {
  maxPrice?: number;
  network?: string;
}

export type BestResult =
  | { status: "recommended"; recommendation: Candidate; alternatives: Candidate[]; excluded: number; notes: string[] }
  | {
      status: "no_match" | "not_assessed" | "no_eligible_endpoint";
      recommendation: null;
      alternatives: Candidate[];
      excluded: number;
      notes: string[];
    };

export function compareCandidates(a: Candidate, b: Candidate): number {
  const pa = numericPrice(a.price);
  const pb = numericPrice(b.price);
  const sameCurrency = a.price?.currency != null && a.price.currency === b.price?.currency;
  return (
    (b.trust.score ?? -1) - (a.trust.score ?? -1) ||
    b.hit.relevance - a.hit.relevance ||
    (sameCurrency && pa !== null && pb !== null ? pa - pb : 0) ||
    a.hit.entry.entry_id.localeCompare(b.hit.entry.entry_id)
  );
}

export function toCandidate(bundle: Bundle, hit: SearchHit): Candidate {
  const { assessment, price } = projectionsFor(bundle, hit.entry);
  return { hit, trust: trustOf(hit.entry, assessment), price: priceOf(price) };
}

export function pickBest(bundle: Bundle, hits: SearchHit[], options: BestOptions = {}): BestResult {
  if (hits.length === 0) {
    return { status: "no_match", recommendation: null, alternatives: [], excluded: 0, notes: ["No published endpoint matched this task."] };
  }
  const top = hits[0].relevance;
  const relevant = hits.filter((h) => h.relevance >= top * RELEVANCE_RATIO).map((h) => toCandidate(bundle, h));

  const notes: string[] = [];
  const eligible = relevant.filter((c) => {
    if (options.network && !c.hit.entry.network_ids.includes(options.network)) return false;
    if (options.maxPrice !== undefined) {
      const p = numericPrice(c.price);
      if (p === null || p > options.maxPrice) return false;
    }
    return true;
  });
  const excluded = relevant.length - eligible.length;
  if (excluded > 0) {
    notes.push(
      `${excluded} relevant endpoint(s) left out by your limits` +
        (options.maxPrice !== undefined ? "; endpoints without a current advertised price are left out when a price limit is set" : "") +
        ".",
    );
  }
  if (eligible.length === 0) {
    return { status: "no_eligible_endpoint", recommendation: null, alternatives: [], excluded, notes };
  }

  const scored = eligible.filter((c) => c.trust.score !== null);
  if (scored.length === 0) {
    notes.push(
      "None of the relevant endpoints has a current Dolores assessment, so none has a trust score and their quality can't be compared. " +
        "They are listed by relevance only; do not present any of them as the best or most trusted.",
    );
    return { status: "not_assessed", recommendation: null, alternatives: eligible.slice(0, 5), excluded, notes };
  }

  scored.sort(compareCandidates);
  const unscored = eligible.length - scored.length;
  if (unscored > 0) notes.push(`${unscored} other relevant endpoint(s) have no trust score yet and were not compared.`);
  if (scored.some((c) => c.trust.demo)) {
    notes.push("Some trust scores come from DEMO assessments, not real measurements. Say so when you report them.");
  }
  const [first, ...rest] = scored;
  return { status: "recommended", recommendation: first, alternatives: rest.slice(0, 4), excluded, notes };
}
