import { normalized, warnings } from "./routes.js";
import { z } from "zod";
import type { Listing } from "./atlas.js";
import { estimate } from "./compare.js";

const token = z.string().regex(/^[a-zA-Z0-9_:.-]{1,160}$/);
export const atomic = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);
export const offer = z.object({
  scheme: token,
  network: token,
  asset: token,
  payTo: token,
  amount: atomic,
  maxTimeoutSeconds: z.number().int().positive().max(2147483647),
});
export const challenge = z.object({
  x402Version: z.literal(2),
  resource: z.object({ url: z.string().max(2048) }),
  accepts: z.array(offer).min(1).max(64),
});
export const policy = z
  .object({
    network: token,
    asset: token,
    payTo: token,
    maxAmountAtomic: atomic,
    maxTimeoutSeconds: z.number().int().positive().max(2147483647),
  })
  .strict();
export function protocols(row: Listing) {
  const evidence = row.protocolEvidence ?? [];
  return {
    classification: evidence.length
      ? new Set(evidence.map((e) => e.protocol)).size > 1
        ? "dual_advertised"
        : evidence[0].protocol + "_advertised"
      : "unknown",
    evidence,
    liveVerified: false,
  };
}
export function pricing(row: Listing) {
  const rate = estimate(row, 1);
  return {
    normalizedOffers: normalized(row.offers ?? []),
    warnings: warnings(row.offers ?? []),
    confidence: !rate
      ? "unknown"
      : rate.conditional
        ? "conditional"
        : "advertised",
    circle:
      !row.x402Scoped && row.price
        ? { listed: row.price, billingUnit: row.billingUnit ?? "unknown" }
        : null,
    mpp:
      row.mppHint || row.mppRate
        ? { hint: row.mppHint ?? null, rate: row.mppRate ?? null }
        : null,
    bazaar: row.offers ?? [],
    estimateSource: !rate
      ? null
      : row.x402Scoped
        ? "bazaar_x402_exact"
        : rate.basis.startsWith("Circle")
          ? "circle_listing"
          : row.mppHint
            ? "mpp_amount_hint"
            : "mpp_fixed_rate",
    estimateUnit: !rate
      ? null
      : rate.conditional
        ? "assumed_per_request"
        : "per_request",
    status: "advertised",
    feesIncluded: false,
  };
}
function same(a: string, b: string) {
  return /^0x[0-9a-f]{40}$/i.test(a)
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}
export function addressIssues(item: z.infer<typeof offer>) {
  const reasons: string[] = [];
  const evm = /^eip155:[1-9]\d*$/.test(item.network);
  const sol = /^solana:[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(item.network);
  if (!evm && !sol) reasons.push("unsupported_network");
  const addr = evm
    ? /^0x(?!0{40}$)[a-fA-F0-9]{40}$/
    : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  if (!addr.test(item.asset) || !addr.test(item.payTo))
    reasons.push("invalid_address_format");
  return reasons;
}
export function validate(
  row: Listing,
  input: z.infer<typeof challenge>,
  limits: z.infer<typeof policy>,
) {
  const checks = input.accepts.map((item, index) => {
    const reasons: string[] = [];
    if (input.resource.url !== row.url) reasons.push("resource_mismatch");
    if (item.scheme !== "exact") reasons.push("unsupported_scheme");
    if (item.network !== limits.network) reasons.push("network_mismatch");
    if (!same(item.asset, limits.asset)) reasons.push("asset_mismatch");
    if (!same(item.payTo, limits.payTo)) reasons.push("recipient_mismatch");
    if (BigInt(item.amount) > BigInt(limits.maxAmountAtomic))
      reasons.push("over_limit");
    if (item.maxTimeoutSeconds > limits.maxTimeoutSeconds)
      reasons.push("timeout_exceeds_policy");
    reasons.push(...addressIssues(item));
    const known =
      row.offers?.filter(
        (o) =>
          o.network === item.network &&
          o.scheme === item.scheme &&
          same(o.asset, item.asset),
      ) ?? [];
    const matched = known.some(
      (o) =>
        same(o.payTo, item.payTo) &&
        o.amount === item.amount &&
        o.maxTimeoutSeconds === item.maxTimeoutSeconds,
    );
    return {
      index,
      matchesPolicy: !reasons.length,
      reasons,
      catalogComparison: !known.length
        ? "unknown"
        : matched
          ? "matches"
          : "differs",
    };
  });
  return {
    checks,
    matchingIndexes: checks.filter((c) => c.matchesPolicy).map((c) => c.index),
    paymentAuthorized: false,
    note: "Checks supplied terms only. A match does not authenticate the challenge, prove ownership or guarantee delivery.",
  };
}
