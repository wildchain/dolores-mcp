/**
 * Trust score (trust-v1): one 0-100 number per endpoint, computed only from
 * the endpoint's current published Dolores assessment. No assessment, no
 * score. Every input is returned beside the score so it can be checked.
 *
 *   checks    = passed / (passed + failed) over the seven dimensions
 *               (identity, provenance, payment_compatibility, settlement,
 *                delivery, schema, correctness); other statuses don't count
 *   delivery  = the delivery success rate metric, 0..1, when published
 *   base      = weighted mean of the parts present: checks 0.6, delivery 0.4
 *   coverage  = base x (0.7 + 0.3 x decided/7): more decided checks, more weight
 *   state     = x 0.9 when the assessment is only partial
 *   tier      = +5 while a current tier is held
 *   score     = round(100 x result), at most 100
 */
import { DIMENSIONS, type Assessment, type Entry } from "./model.js";

export const TRUST_METHOD = "trust-v1";

const WEIGHT_CHECKS = 0.6;
const WEIGHT_DELIVERY = 0.4;
const TIER_BONUS = 5;
const PARTIAL_FACTOR = 0.9;

export interface Trust {
  /** 0-100, or null when the endpoint has no current assessment to score. */
  score: number | null;
  method: typeof TRUST_METHOD;
  assessment_state: string;
  checks_passed: number;
  checks_failed: number;
  checks_decided: number;
  delivery_rate: number | null;
  tier: string | null;
  /** True when the assessment is demo data, never a real measurement. */
  demo: boolean;
}

/** The delivery success metric, as a 0..1 rate, if one is available. */
function deliveryRate(assessment: Assessment): number | null {
  for (const m of assessment.metrics) {
    if (m.state !== "available" || m.value == null) continue;
    if (!/delivery|success/i.test(m.id)) continue;
    const v = m.unit === "percent" ? m.value / 100 : m.value;
    if (v >= 0 && v <= 1) return v;
  }
  return null;
}

export function isDemo(assessment: Assessment | null): boolean {
  return !!assessment && (assessment as { demo?: unknown }).demo === true;
}

export function trustOf(entry: Entry, assessment: Assessment | null): Trust {
  const state = entry.assessment_state;
  const usable = state === "assessed" || state === "partial";
  let passed = 0;
  let failed = 0;
  if (assessment && usable) {
    for (const d of DIMENSIONS) {
      const s = assessment.dimensions[d].status;
      if (s === "passed") passed++;
      else if (s === "failed") failed++;
    }
  }
  const decided = passed + failed;
  const delivery = assessment && usable ? deliveryRate(assessment) : null;
  const base: Trust = {
    score: null,
    method: TRUST_METHOD,
    assessment_state: state,
    checks_passed: passed,
    checks_failed: failed,
    checks_decided: decided,
    delivery_rate: delivery,
    tier: entry.tier?.label ?? null,
    demo: isDemo(assessment),
  };
  if (!assessment || !usable) return base;

  const parts: [number, number][] = [];
  if (decided > 0) parts.push([passed / decided, WEIGHT_CHECKS]);
  if (delivery !== null) parts.push([delivery, WEIGHT_DELIVERY]);
  if (parts.length === 0) return base;

  const weight = parts.reduce((s, [, w]) => s + w, 0);
  let value = parts.reduce((s, [v, w]) => s + v * w, 0) / weight;
  value *= 0.7 + 0.3 * (decided / DIMENSIONS.length);
  if (state === "partial") value *= PARTIAL_FACTOR;
  const score = Math.min(100, Math.round(value * 100) + (entry.tier ? TIER_BONUS : 0));
  return { ...base, score };
}
