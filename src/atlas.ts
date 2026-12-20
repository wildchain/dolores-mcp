import { offer } from "./protocol.js";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { z } from "zod";
import type { Loaded } from "./catalog-store.js";
import { projectionsFor } from "./effective.js";
import { priceOf } from "./rank.js";
import { trustOf } from "./trust.js";
import {
  resourceKey,
  usageScore,
  type UsageIndex,
  type Observation,
} from "./usage.js";

export type Listing = {
  x402Scoped?: boolean;
  protocolEvidence?: {
    protocol: "x402" | "mpp";
    source: string;
    version?: number;
  }[];
  offersCapturedAt?: string;
  offers?: z.infer<typeof offer>[];
  id: string;
  provider: string;
  method: string;
  url: string;
  description: string;
  sources: string[];
  price: string | null;
  billingUnit?: string;
  networks?: string[];
  mppHint?: string;
  mppRate?: { amount: string; asset: string; unit: string; method: string };
  mppDescription?: string;
  observation: Observation | null;
  usage: number | null;
  trust: number | null;
};
export function safeUrl(url: string) {
  try {
    const u = new URL(url);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.hash &&
      !u.search &&
      !!u.hostname
    );
  } catch {
    return false;
  }
}
const service = z.object({
  name: z.string(),
  serviceUrl: z.string(),
  status: z.string(),
  provider: z.object({ name: z.string() }).nullish(),
  endpoints: z.array(
    z
      .object({
        path: z.string(),
        method: z.string(),
        description: z.string().nullish(),
        payment: z
          .object({
            amountHint: z.string().nullish(),
            intent: z.string().optional(),
            method: z.string().optional(),
            amount: z.string().optional(),
            decimals: z.number().int().min(0).max(30).optional(),
            currency: z.string().optional(),
            dynamic: z.boolean().optional(),
            unitType: z.string().optional(),
          })
          .nullish()
          .catch(undefined),
      })
      .passthrough(),
  ),
});
const resource = z.object({
  x402Version: z.number().int().optional(),
  resource: z.string(),
  serviceName: z.string().nullish(),
  description: z.string().nullish(),
  quality: z
    .object({
      l30DaysTotalCalls: z.number(),
      l30DaysUniquePayers: z.number(),
      lastCalledAt: z.string().nullish(),
    })
    .nullish(),
  accepts: z
    .array(z.object({ network: z.string(), payTo: z.string() }).passthrough())
    .optional(),
  extensions: z.object({
    bazaar: z.object({
      info: z.object({ input: z.object({ method: z.string() }) }),
    }),
  }),
});

export function makeAtlas(loaded: Loaded, usage: UsageIndex, dir = "data") {
  const bundle = loaded.snapshot.bundle;
  const read = (name: string) =>
    JSON.parse(readFileSync(dir + "/" + name, "utf8"));
  const rows: Listing[] = [];
  const byKey = new Map<string, Listing>();
  function add(row: Listing) {
    if (!safeUrl(row.url) || !/^(GET|POST|PUT|DELETE|PATCH)$/i.test(row.method))
      return;
    const key = resourceKey(row.method, row.url);
    row.networks = [
      ...new Set([
        ...(row.networks ?? []),
        ...(row.observation?.payees.map((p) => p.network) ?? []),
      ]),
    ];
    const prev = byKey.get(key);
    if (prev) {
      prev.protocolEvidence = [
        ...(prev.protocolEvidence ?? []),
        ...(row.protocolEvidence ?? []).filter(
          (e) =>
            !prev.protocolEvidence?.some(
              (p) =>
                p.protocol === e.protocol &&
                p.source === e.source &&
                p.version === e.version,
            ),
        ),
      ];
      if (row.offers?.length)
        prev.offersCapturedAt = prev.offers?.length
          ? [prev.offersCapturedAt ?? "", row.offersCapturedAt ?? ""].sort()[0]
          : row.offersCapturedAt;
      if (row.offers?.length)
        prev.offers = Array.from(
          new Map(
            [...(prev.offers ?? []), ...row.offers].map((o) => [
              JSON.stringify(o),
              o,
            ]),
          ).values(),
        );
      prev.networks = [...new Set([...(prev.networks ?? []), ...row.networks])];
      prev.mppHint ??= row.mppHint;
      prev.mppRate ??= row.mppRate;
      prev.mppDescription ??= row.mppDescription;
      for (const s of row.sources)
        if (!prev.sources.includes(s)) prev.sources.push(s);
      return;
    }
    byKey.set(key, row);
    rows.push(row);
  }
  for (const e of bundle.entries) {
    const { method, url } = e.endpoint;
    if (!url) continue;
    const key = resourceKey(method, url);
    const obs = usage[key] ?? null;
    const { price, assessment } = projectionsFor(bundle, e);
    const p = priceOf(price);
    add({
      id: e.entry_id,
      protocolEvidence: e.protocol_ids.includes("x402")
        ? [{ protocol: "x402", source: "Circle" }]
        : [],
      method,
      url,
      provider: e.provider.name,
      description:
        e.source_metadata?.endpoint_description ||
        e.description ||
        e.service.name,
      sources: obs ? ["Circle", "Bazaar"] : ["Circle"],
      networks: e.network_ids,
      billingUnit: p?.billing_unit,
      price:
        p?.state === "available" && p.amount
          ? [p.amount, p.currency].join(" ")
          : null,
      observation: obs,
      usage: obs ? usageScore(obs) : null,
      trust: trustOf(e, assessment).score,
    });
  }
  if (existsSync(dir + "/usage"))
    for (const f of readdirSync(dir + "/usage").sort()) {
      if (!/\.(extra|json)$/.test(f)) continue;
      const page = read("usage/" + f);
      for (const item of page.resources ?? []) {
        const parsed = resource.safeParse(item);
        if (!parsed.success) continue;
        const r = parsed.data,
          url = r.resource,
          method = r.extensions.bazaar.info.input.method.toUpperCase();
        if (!safeUrl(url)) continue;
        const q = r.quality;
        const observation = q
          ? {
              observedAt: page.observed,
              calls30d: q.l30DaysTotalCalls,
              payers30d: q.l30DaysUniquePayers,
              lastCalledAt: q.lastCalledAt ?? null,
              payees: (r.accepts ?? []).map((a) => ({
                network: a.network,
                address: a.payTo,
              })),
            }
          : null;
        add({
          id: resourceKey(method, url),
          provider: r.serviceName || new URL(url).hostname,
          method,
          url,
          description: r.description || "",
          sources: ["Bazaar"],
          protocolEvidence: r.x402Version
            ? [{ protocol: "x402", source: "Bazaar", version: r.x402Version }]
            : [],
          offersCapturedAt:
            typeof page.observed === "string" ? page.observed : undefined,
          offers:
            r.x402Version === 2
              ? r.accepts?.flatMap((a) => {
                  const parsed = offer.safeParse(a);
                  return parsed.success ? [parsed.data] : [];
                })
              : undefined,
          price: null,
          observation,
          usage: observation ? usageScore(observation) : null,
          trust: null,
        });
      }
    }
  const file = "usage-mpp.raw.json";
  if (existsSync(dir + "/" + file))
    for (const raw of read(file).services) {
      const s = service.safeParse(raw);
      if (
        !s.success ||
        s.data.status !== "active" ||
        !safeUrl(s.data.serviceUrl)
      )
        continue;
      for (const ep of s.data.endpoints) {
        if (!ep.path.startsWith("/") || ep.path.startsWith("//")) continue;
        const url = s.data.serviceUrl.replace(/\/$/, "") + ep.path,
          method = ep.method.toUpperCase();
        const pay = ep.payment;
        let mppRate: Listing["mppRate"];
        if (
          pay?.intent === "charge" &&
          !pay.dynamic &&
          pay.amount &&
          /^\d+$/.test(pay.amount) &&
          pay.currency &&
          pay.method &&
          pay.decimals !== undefined
        ) {
          const digits = pay.amount.padStart(pay.decimals + 1, "0");
          const amount = pay.decimals
            ? (
                digits.slice(0, -pay.decimals) +
                "." +
                digits.slice(-pay.decimals)
              ).replace(/\.?0+$/, "")
            : digits;
          mppRate = {
            amount,
            asset: pay.currency,
            unit: pay.unitType || "unknown",
            method: pay.method,
          };
        }
        add({
          id: resourceKey(method, url),
          mppRate,
          method,
          url,
          provider: s.data.provider?.name || s.data.name,
          description: ep.description || s.data.name,
          mppDescription: ep.description ?? undefined,
          mppHint: ep.payment?.amountHint ?? undefined,
          sources: ["MPP"],
          protocolEvidence:
            pay?.method && pay.intent
              ? [{ protocol: "mpp", source: "MPP" }]
              : [],
          observation: null,
          price: null,
          usage: null,
          trust: null,
        });
      }
    }
  const summary = {
    total: rows.length,
    sources: Object.fromEntries(
      ["Circle", "Bazaar", "MPP"].map((s) => [
        s,
        rows.filter((r) => r.sources.includes(s)).length,
      ]),
    ),
    mppCaptured: existsSync(dir + "/" + file)
      ? statSync(dir + "/" + file).mtime.toISOString()
      : null,
    circleCaptured:
      read("usage-catalog.json").x_dolores_snapshot?.read_at ?? null,
  };
  return { rows, summary };
}
export type Atlas = ReturnType<typeof makeAtlas>;
