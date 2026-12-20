import { z } from "zod";
import type { Listing } from "./atlas.js";

const base = "eip155:8453";
const solana = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
// Circle native USDC only. Never infer decimals from a symbol supplied by a seller.
const nativeUSDC = (network: string, asset: string) =>
  (network === base &&
    asset.toLowerCase() === "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913") ||
  (network === solana &&
    asset === "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");

export const scope = {
  protocol: z.enum(["any", "x402", "mpp", "dual"]).default("any"),
  network: z
    .string()
    .regex(/^(base|solana|eip155:[0-9]+|solana:[a-zA-Z0-9]+)$/i)
    .optional()
    .describe("Base, Solana or exact CAIP-2 network for x402"),
  asset: z
    .string()
    .regex(/^[a-zA-Z0-9]{1,100}$/)
    .optional()
    .describe("USDC or exact x402 token address"),
};
const selectionSchema = z.object(scope);
export type Scope = z.infer<typeof selectionSchema>;
type Offers = NonNullable<Listing["offers"]>;
export function normalized(offers: Offers) {
  return offers.map((o) => {
    const units =
      o.scheme === "exact" && nativeUSDC(o.network, o.asset)
        ? o.amount.padStart(7, "0")
        : null;
    return {
      ...o,
      perRequest: units
        ? (units.slice(0, -6) + "." + units.slice(-6)).replace(/\.?0+$/, "") +
          " USDC"
        : null,
    };
  });
}
export function warnings(offers: Offers) {
  const recipients = new Map<string, Set<string>>();
  for (const o of offers) {
    const group = recipients.get(o.network) ?? new Set<string>();
    group.add(
      o.network.startsWith("eip155:") ? o.payTo.toLowerCase() : o.payTo,
    );
    recipients.set(o.network, group);
  }
  return [...recipients]
    .filter(([, s]) => s.size > 1)
    .map(
      ([network]) =>
        "Multiple advertised recipients on " +
        network +
        ". Verify payTo independently before paying.",
    );
}
export function route<T extends Listing>(row: T, s: Scope): T | null {
  const has = (p: string) =>
    row.protocolEvidence?.some((e) => e.protocol === p);
  const scoped = !!(s.network || s.asset);
  if (s.protocol === "dual" && !(has("x402") && has("mpp"))) return null;
  if (s.protocol === "mpp")
    return !scoped && has("mpp")
      ? {
          ...row,
          price: null,
          billingUnit: undefined,
          offers: [],
          networks: [],
        }
      : null;
  if (!scoped && s.protocol === "any") return row;
  if (!has("x402")) return null;
  const network =
    s.network?.toLowerCase() === "base"
      ? base
      : s.network?.toLowerCase() === "solana"
        ? solana
        : s.network;
  const offers = (row.offers ?? []).filter(
    (o) =>
      o.scheme === "exact" &&
      (!network || network === o.network) &&
      (!s.asset ||
        (s.asset.toUpperCase() === "USDC"
          ? nativeUSDC(o.network, o.asset)
          : o.network.startsWith("eip155:")
            ? o.asset.toLowerCase() === s.asset.toLowerCase()
            : o.asset === s.asset)),
  );
  if (scoped && !offers.length) return null;
  const prices = new Set(normalized(offers).map((o) => o.perRequest));
  const price = prices.size === 1 ? [...prices][0] : null;
  return {
    ...row,
    offers,
    networks: [...new Set(offers.map((o) => o.network))],
    mppHint: undefined,
    mppRate: undefined,
    price,
    billingUnit: price ? "request" : "unknown",
    x402Scoped: true,
  };
}
export function chatScope(text: string): Scope {
  const network = text.match(/\b(base|solana)\b/i)?.[1];
  const asset = /\busdc\b/i.test(text) ? "USDC" : undefined;
  const x = /\bx402\b/i.test(text),
    m = /\bmpp\b/i.test(text);
  if (!x && !m && !(network && asset)) return { protocol: "any" };
  return { protocol: x && m ? "dual" : m ? "mpp" : "x402", network, asset };
}
