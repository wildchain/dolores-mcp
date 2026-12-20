import { assess, riskSchema } from "./payment-risk.js";
import { scope, route } from "./routes.js";
import {
  offer,
  pricing,
  protocols,
  challenge,
  policy,
  validate,
} from "./protocol.js";
import { eligibility, preflight } from "./preflight.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Atlas, Listing } from "./atlas.js";
import { estimate, compareSummary } from "./compare.js";
import { rankOptions, requestExample } from "./decision.js";
import { usageScore } from "./usage.js";

const id = z
  .string()
  .min(1)
  .max(2048)
  .describe("Exact id from recommend_endpoint or scout_chat");
const requests = z.number().int().positive().max(1_000_000_000);
const constraints = {
  ...scope,
  requests,
  budget: z
    .number()
    .min(0)
    .max(1_000_000_000)
    .optional()
    .describe("Total spending cap before fees for all requests"),
  currency: z.enum(["USD", "USDC"]).default("USD"),
  prioritize: z.enum(["relevance", "usage"]).default("relevance"),
};
const source = z.enum(["All", "Circle", "Bazaar", "MPP"]).default("All");
const annotations = { readOnlyHint: true, destructiveHint: false };
const quoteSchema = z
  .object({ total: z.string(), basis: z.string(), conditional: z.boolean() })
  .nullable();
const protocolInfo = z.object({
  classification: z.enum([
    "x402_advertised",
    "mpp_advertised",
    "dual_advertised",
    "unknown",
  ]),
  evidence: z.array(
    z.object({
      protocol: z.enum(["x402", "mpp"]),
      source: z.string(),
      version: z.number().optional(),
    }),
  ),
  liveVerified: z.literal(false),
});
const pricingInfo = z.object({
  normalizedOffers: z.array(
    offer.extend({ perRequest: z.string().nullable() }),
  ),
  warnings: z.array(z.string()),
  confidence: z.string(),
  circle: z.object({ listed: z.string(), billingUnit: z.string() }).nullable(),
  bazaar: z.array(offer),
  mpp: z
    .object({
      hint: z.string().nullable(),
      rate: z
        .object({
          amount: z.string(),
          asset: z.string(),
          unit: z.string(),
          method: z.string(),
        })
        .nullable(),
    })
    .nullable(),
  estimateSource: z.string().nullable(),
  estimateUnit: z.string().nullable(),
  status: z.literal("advertised"),
  feesIncluded: z.literal(false),
});
const endpoint = z.object({
  paymentRisk: riskSchema,
  pricing: pricingInfo,
  protocols: protocolInfo,
  id: z.string(),
  provider: z.string(),
  method: z.string(),
  url: z.string(),
  sources: z.array(z.string()),
  listedPrice: z.string().nullable(),
  billingUnit: z.string(),
  estimate: quoteSchema,
  calls30d: z.number().nullable(),
  payers30d: z.number().nullable(),
  observedAt: z.string().nullable(),
  trust: z.number().nullable(),
  networks: z.array(z.string()),
});
function describe(row: Listing, count: number) {
  return {
    id: row.id,
    provider: row.provider,
    method: row.method,
    url: row.url,
    sources: row.sources,
    paymentRisk: assess(row),
    pricing: pricing(row),
    protocols: protocols(row),
    listedPrice: row.price,
    billingUnit: row.billingUnit ?? "unknown",
    estimate: estimate(row, count),
    calls30d: row.observation?.calls30d ?? null,
    payers30d: row.observation?.payers30d ?? null,
    observedAt: row.observation?.observedAt ?? null,
    trust: row.trust,
    networks: row.networks ?? [],
  };
}
export function structuredResult(data: Record<string, unknown>) {
  // Match the JSON wire format even for in-memory MCP clients.
  const text = JSON.stringify(data);
  return {
    structuredContent: JSON.parse(text) as Record<string, unknown>,
    content: [{ type: "text" as const, text }],
  };
}
function failure(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}
const decisionOutput = z.object({
  recommendedId: z.string().nullable(),
  answer: z.string(),
  requests,
  results: z.array(endpoint.extend({ fit: z.string() })),
  decision: z
    .object({
      priorities: z.array(z.string()),
      considered: z.number(),
      resultLimit: z.number(),
      ranking: z.array(
        z.object({
          id: z.string(),
          provider: z.string(),
          path: z.string(),
          rank: z.number(),
          fit: z.string(),
          observedCalls30d: z.number().nullable(),
          originalPosition: z.number(),
          disposition: z.string(),
          reason: z.string(),
        }),
      ),
      reason: z.string(),
      basis: z.string(),
      confidence: z.string(),
      note: z.string(),
    })
    .passthrough()
    .nullable(),
  replay: z.object({ ids: z.array(z.string()), ...constraints }).nullable(),
});
const limitsSchema = z.object(constraints);
type Limits = z.infer<typeof limitsSchema>;
function decide(rows: Listing[], limits: Limits) {
  const { requests, budget, currency, prioritize } = limits;
  // Expand scientific notation before the integer-based price comparison.
  const amount = budget?.toLocaleString("en-US", {
    useGrouping: false,
    maximumFractionDigits: 18,
  });
  if (amount !== undefined && Number(amount) !== budget)
    return failure("Budget exceeds supported decimal precision.");
  const selected = rankOptions(rows, requests, {
    byUsage: prioritize === "usage",
    budget: amount === undefined ? undefined : { amount, asset: currency },
  });
  const results =
    selected?.results.map((row, i) => ({
      ...describe(row, requests),
      fit: selected.decision.options[i].fit,
    })) ?? [];
  const first = results[0];
  return structuredResult({
    recommendedId:
      first && (budget === undefined || first.fit === "Within budget")
        ? first.id
        : null,
    answer: selected?.answer ?? "No task match in this snapshot.",
    requests,
    results,
    decision: selected?.decision ?? null,
    replay: rows.length ? { ids: rows.map((r) => r.id), ...limits } : null,
  });
}

export function registerEndpointTools(
  server: McpServer,
  atlas: Atlas,
  discover: (rows: Listing[], task: string) => Promise<Listing[]>,
) {
  const resolve = (ids: string[]) => {
    const rows = ids.map((key) => atlas.rows.find((r) => r.id === key));
    return new Set(ids).size === ids.length &&
      rows.every((row): row is Listing => !!row)
      ? rows
      : null;
  };
  const missing = () =>
    failure(
      "Supply distinct endpoint IDs from this snapshot. Call recommend_endpoint to refresh them.",
    );
  server.registerTool(
    "assess_payment_risk",
    {
      description:
        "Offline x402 risk and readiness for an endpoint. Repeat network and asset from recommendation. No authorization or live request. Use preflight_endpoint separately only with explicit permission.",
      inputSchema: z
        .object({
          id,
          ...scope,
          protocol: z.enum(["x402", "dual"]).default("x402"),
          requests: requests.default(1),
          budget: constraints.budget,
          currency: constraints.currency,
        })
        .strict(),
      outputSchema: riskSchema.extend({
        id,
        provider: z.string(),
        networks: z.array(z.string()),
        requests,
        estimate: quoteSchema,
        budgetFit: z.boolean().nullable(),
      }),
      annotations,
    },
    async ({ id, requests, budget, currency, ...selection }) => {
      const original = resolve([id])?.[0];
      if (!original) return missing();
      const row = route(original, selection);
      if (!row)
        return failure("No advertised x402 route matches this selection.");
      const quote = estimate(row, requests);
      const amount = budget?.toLocaleString("en-US", {
        useGrouping: false,
        maximumFractionDigits: 18,
      });
      if (amount !== undefined && Number(amount) !== budget)
        return failure("Budget exceeds supported decimal precision.");
      const fit =
        amount === undefined || currency !== "USDC" || !quote
          ? null
          : rankOptions([row], requests, {
              byUsage: false,
              budget: { asset: currency, amount },
            })?.decision.options[0].fit === "Within budget";
      return structuredResult({
        id,
        provider: row.provider,
        networks: row.networks ?? [],
        requests,
        estimate: quote,
        budgetFit: fit,
        ...assess(row),
      });
    },
  );
  server.registerTool(
    "get_protocol_compatibility",
    {
      description:
        "Inspect advertised x402 and MPP evidence and eligibility for preflight. No network request. Listings do not prove live compatibility.",
      inputSchema: { ...scope, id },
      outputSchema: {
        id,
        protocols: protocolInfo,
        preflightBlockedBy: z.string().nullable(),
        pricing: pricingInfo,
      },
      annotations,
    },
    async ({ id, ...selection }) => {
      const original = resolve([id])?.[0];
      if (!original) return missing();
      const row = route(original, selection);
      if (!row) return failure("Payment route unavailable");
      return row
        ? structuredResult({
            id,
            protocols: protocols(row),
            pricing: pricing(row),
            preflightBlockedBy: eligibility(row),
          })
        : missing();
    },
  );
  server.registerTool(
    "preflight_endpoint",
    {
      description:
        "Only on explicit buyer request, send one unauthenticated GET or explicitly confirmed fixed Exa search POST (confirmPost=true) to an operator-allowlisted catalog URL. Inspect x402 v2 PAYMENT-REQUIRED. No redirects, signing, payments or retries. A challenge does not prove delivery.",
      inputSchema: z
        .object({
          id,
          confirmLiveRequest: z.literal(true),
          confirmPost: z.boolean().optional(),
        })
        .strict(),
      outputSchema: z.object({
        id,
        status: z.string(),
        paymentSent: z.literal(false),
        catalogComparison: z
          .array(z.object({ index: z.number(), status: z.string() }))
          .optional(),
        challenge: challenge.optional(),
        confidence: z.literal("live_observed").optional(),
        normalizedOffers: pricingInfo.shape.normalizedOffers.optional(),
        warnings: z.array(z.string()).optional(),
        httpStatus: z.number().optional(),
        reason: z.string().optional(),
        observedAt: z.string().optional(),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
        destructiveHint: false,
      },
    },
    async ({ id, confirmPost }, extra) => {
      const row = resolve([id])?.[0];
      return row
        ? structuredResult({
            id,
            paymentSent: false,
            ...(await preflight(
              row,
              extra.signal,
              undefined,
              undefined,
              confirmPost,
            )),
          })
        : missing();
    },
  );
  server.registerTool(
    "validate_payment_requirements",
    {
      description:
        "Offline comparison of x402 v2 exact offers against independently supplied buyer constraints. Use the challenge from preflight_endpoint and a trusted network, asset address, payTo, maximum atomic amount string and timeout. No payment authorization.",
      inputSchema: z.object({ id, challenge, policy }).strict(),
      outputSchema: {
        id,
        checks: z.array(
          z.object({
            index: z.number(),
            matchesPolicy: z.boolean(),
            reasons: z.array(z.string()),
            catalogComparison: z.string(),
          }),
        ),
        matchingIndexes: z.array(z.number()),
        paymentAuthorized: z.literal(false),
        note: z.string(),
      },
      annotations,
    },
    async ({ id, challenge, policy }) => {
      const row = resolve([id])?.[0];
      return row
        ? structuredResult({ id, ...validate(row, challenge, policy) })
        : missing();
    },
  );
  server.registerTool(
    "recommend_endpoint",
    {
      description:
        "Discover paid APIs by task across the local snapshot. Supply request volume and optionally a total cap. Null recommendedId means no confirmed fit. Pass replay to explain_recommendation.",
      inputSchema: z
        .object({
          task: z.string().trim().min(2).max(500),
          source,
          ...constraints,
        })
        .strict(),
      outputSchema: decisionOutput,
      annotations,
    },
    async ({ task, source, ...limits }) => {
      const rows = atlas.rows
        .filter((r) => source === "All" || r.sources.includes(source))
        .flatMap((r) => route(r, limits) ?? []);
      return decide(await discover(rows, task), limits);
    },
  );
  server.registerTool(
    "explain_recommendation",
    {
      description:
        "Pass the exact replay object returned by recommend_endpoint. Recompute budget fit, trade-offs and missing evidence on the current snapshot without model inference. Preserve ID order for ties.",
      inputSchema: z
        .object({ ids: z.array(id).min(1).max(12), ...constraints })
        .strict(),
      outputSchema: decisionOutput,
      annotations,
    },
    async ({ ids, ...limits }) => {
      const rows = resolve(ids);
      if (!rows) return missing();
      const selected = rows.flatMap((r) => route(r, limits) ?? []);
      return selected.length === rows.length
        ? decide(selected, limits)
        : failure("Payment route unavailable");
    },
  );
  server.registerTool(
    "compare_endpoints",
    {
      description:
        "Compare two to four task-compatible endpoint IDs in supplied order. Prices may have different billing units. Usage is partial.",
      inputSchema: { ids: z.array(id).min(2).max(4), requests, ...scope },
      outputSchema: {
        results: z.array(endpoint),
        requests,
        mostObserved: z.string().nullable(),
        missing: z.array(z.string()),
      },
      annotations,
    },
    async ({ ids, requests, ...selection }) => {
      const rows = resolve(ids)?.flatMap((r) => route(r, selection) ?? []);
      if (rows && rows.length !== ids.length)
        return failure("Payment route unavailable");
      if (!rows) return missing();
      const summary = compareSummary(rows, requests);
      return structuredResult({
        results: rows.map((r) => describe(r, requests)),
        requests,
        mostObserved: summary.most,
        missing: summary.missing,
      });
    },
  );
  server.registerTool(
    "estimate_cost",
    {
      description:
        "Calculate a total for one endpoint before fees. Null means unknown. Conditional estimates assume billing per request. No currency conversion.",
      inputSchema: { ...scope, id, requests },
      outputSchema: {
        id,
        requests,
        estimate: quoteSchema,
        pricing: pricingInfo,
        feesIncluded: z.boolean(),
      },
      annotations,
    },
    async ({ id, requests, ...selection }) => {
      const original = resolve([id])?.[0];
      if (!original) return missing();
      const row = route(original, selection);
      if (!row) return failure("Payment route unavailable");
      return row
        ? structuredResult({
            id,
            requests,
            estimate: estimate(row, requests),
            pricing: pricing(row),
            feesIncluded: false,
          })
        : missing();
    },
  );
  server.registerTool(
    "get_usage_intelligence",
    {
      description:
        "Partial Bazaar activity for one endpoint. Unknown is not zero. Usage score expires after 48 hours and does not establish reliability.",
      inputSchema: { id },
      outputSchema: {
        id,
        source: z.string(),
        calls30d: z.number().nullable(),
        payers30d: z.number().nullable(),
        lastCalledAt: z.string().nullable(),
        observedAt: z.string().nullable(),
        usageScore100: z.number().nullable(),
      },
      annotations,
    },
    async ({ id }) => {
      const row = resolve([id])?.[0];
      if (!row) return missing();
      const o = row.observation,
        score = o ? usageScore(o) : null;
      return structuredResult({
        id,
        source: "Bazaar",
        calls30d: o?.calls30d ?? null,
        payers30d: o?.payers30d ?? null,
        lastCalledAt: o?.lastCalledAt ?? null,
        observedAt: o?.observedAt ?? null,
        usageScore100: score === null ? null : Math.round(score * 100),
      });
    },
  );
  server.registerTool(
    "get_payment_details",
    {
      description:
        "Read advertised rates, networks and recipients. Shared recipients are possible. Does not verify x402, authorize payment or contact providers.",
      inputSchema: { ...scope, id },
      outputSchema: {
        id,
        sources: z.array(z.string()),
        networks: z.array(z.string()),
        advertisedRecipients: z.array(
          z.object({ network: z.string(), address: z.string() }),
        ),
        price: z.string().nullable(),
        billingUnit: z.string(),
        mppHint: z.string().nullable(),
        mppRate: z
          .object({
            amount: z.string(),
            asset: z.string(),
            method: z.string(),
            unit: z.string(),
          })
          .nullable(),
        paymentRisk: riskSchema,
        pricing: pricingInfo,
        verification: z.string(),
      },
      annotations,
    },
    async ({ id, ...selection }) => {
      const original = resolve([id])?.[0];
      if (!original) return missing();
      const row = route(original, selection);
      if (!row) return failure("Payment route unavailable");
      return row
        ? structuredResult({
            id,
            sources: row.sources,
            networks: row.networks ?? [],
            advertisedRecipients:
              selection.protocol === "mpp"
                ? []
                : row.x402Scoped
                  ? row.offers?.map((o) => ({
                      network: o.network,
                      address: o.payTo,
                    }))
                  : (row.observation?.payees ?? []),
            price: row.price,
            billingUnit: row.billingUnit ?? "unknown",
            mppHint: row.mppHint ?? null,
            mppRate: row.mppRate ?? null,
            paymentRisk: assess(row),
            pricing: pricing(row),
            verification:
              "Advertised only. Verify challenge and recipient before payment.",
          })
        : missing();
    },
  );
  server.registerTool(
    "get_integration_example",
    {
      description:
        "Return a JavaScript fetch template. Caller must supply provider-specific inputs and authentication. No payments or execution.",
      inputSchema: { id },
      outputSchema: { id, language: z.string(), code: z.string() },
      annotations,
    },
    async ({ id }) => {
      const row = resolve([id])?.[0];
      return row
        ? structuredResult({
            id,
            language: "javascript",
            code: requestExample(row),
          })
        : missing();
    },
  );
}
