import type { SearchHit } from "./search-index.js";
import { RELEVANCE_RATIO } from "./rank.js";

export interface Observation {
  calls30d: number;
  payers30d: number;
  lastCalledAt: string | null;
  observedAt: string;
  activeDays30d?: number;
  payees: {network: string; address: string}[];
}

export type UsageIndex = Record<string, Observation>;
export const resourceKey = (method: string, url: string) => method.toUpperCase() + " " + url;
const day = 86400000;

// Fixed saturation points keep one provider's traffic from moving everyone else's score.
export function usageScore(o: Observation, now = Date.now()) {
  const age = now - Date.parse(o.observedAt);
  const elapsed = o.lastCalledAt ? now - Date.parse(o.lastCalledAt) : Infinity;
  if (!(age >= 0 && age <= 2 * day) || !Number.isSafeInteger(o.calls30d) ||
      !Number.isSafeInteger(o.payers30d) || o.payers30d < 0 || o.calls30d < o.payers30d ||
      (o.calls30d > 0 && (!Number.isFinite(elapsed) || elapsed < 0))) return null;
  if (o.calls30d === 0) return 0;
  const scale = (n: number, cap: number) => Math.min(1, Math.log1p(n) / Math.log1p(cap));
  const base = 40 * scale(o.payers30d, 100) + 30 * scale(o.calls30d, 1000)
    + 20 * Math.max(0, 1 - elapsed / (30 * day));
  const days = o.activeDays30d;
  if (days === undefined) return base / 90;
  if (!Number.isInteger(days) || days < 0 || days > 30) return null;
  return (base + 10 * days / 30) / 100;
}

// Keep unknowns in their original slots. Only reorder comparable, relevant hits.
export function usageRanking(hits: SearchHit[], index: UsageIndex, now = Date.now()) {
  const threshold = (hits[0]?.relevance ?? 0) * RELEVANCE_RATIO;
  const rows = hits.map(hit => {
    const {method, url} = hit.entry.endpoint;
    const obs = url ? index[resourceKey(method, url)] : undefined;
    const score = obs ? usageScore(obs, now) : null;
    const combined = score !== null && hit.relevance >= threshold ? .7 * hit.relevance + .3 * score : null;
    return {hit, combined, usage: score === null ? null : {
      ...obs, source: "coinbase_bazaar", score: Math.round(score * 100), method: "usage-v1"
    }};
  });
  const known = rows.filter(r => r.combined !== null).sort((a,b) => b.combined! - a.combined!);
  let next = 0;
  return rows.map(row => row.combined === null ? row : known[next++]);
}
