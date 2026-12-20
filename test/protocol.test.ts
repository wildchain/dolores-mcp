import { test } from "node:test";
import assert from "node:assert/strict";
import type { Listing } from "../src/atlas.js";
import { preflight, publicAddress } from "../src/preflight.js";
import { challenge, protocols, validate, pricing } from "../src/protocol.js";
import { rankOptions, requestExample } from "../src/decision.js";

const terms = {
  network: "eip155:8453",
  asset: "0x" + "a".repeat(40),
  payTo: "0x" + "b".repeat(40),
  maxTimeoutSeconds: 60,
};
const quote = { ...terms, amount: "9007199254740993", scheme: "exact" };
const row: Listing = {
  id: "fixture",
  method: "GET",
  url: "https://example.com/service",
  provider: "Example",
  sources: ["Circle", "MPP"],
  description: "Example",
  price: "0.007 USDC",
  billingUnit: "unknown",
  observation: null,
  usage: null,
  trust: null,
  mppHint: "$0.007 – $0.015 per request",
  offers: [quote],
};
const sample = challenge.parse({
  x402Version: 2,
  resource: { url: row.url },
  accepts: [quote],
});
const limits = { ...terms, maxAmountAtomic: quote.amount };
const encode = (v: unknown) =>
  Buffer.from(JSON.stringify(v)).toString("base64");
const signal = new AbortController().signal;
test("marketplace membership does not establish protocol support or execution", () => {
  assert.equal(protocols(row).classification, "unknown");
  const dual = protocols({
    ...row,
    protocolEvidence: [
      { protocol: "x402", source: "Circle" },
      { protocol: "mpp", source: "MPP" },
    ],
  });
  assert.equal(dual.classification, "dual_advertised");
  assert.equal(dual.liveVerified, false);
  assert.equal(pricing(row).circle?.billingUnit, "unknown");
  assert.equal(pricing(row).estimateUnit, "per_request");
  assert.match(requestExample(row), /response.status === 402/);
});
test("preflight blocks unapproved URLs, non-GET and private targets", async () => {
  let calls = 0;
  for (const r of [
    { ...row, method: "POST" },
    { ...row, url: "https://127.0.0.1/" },
    { ...row, url: "https://user@example.com/" },
    { ...row, url: "https://example.com:444/" },
    row,
  ]) {
    const result = await preflight(
      r,
      signal,
      async () => {
        calls++;
        return { status: 200 };
      },
      r === row ? "" : r.url,
    );
    assert.equal(result.status, "blocked");
  }
  assert.equal(calls, 0);
  for (const address of [
    "192.168.0.1",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "::1",
    "0.0.0.0",
    "10.2.3.4",
    "172.16.0.1",
  ])
    assert.equal(publicAddress(address), false);
  assert.ok(publicAddress("8.8.8.8"));
});
test("single simulated GET validates header and binds resource, without retry", async () => {
  const run = (header: string, status = 402) =>
    preflight(row, signal, async () => ({ header, status }), row.url);
  assert.equal((await run(encode(sample))).status, "challenge_observed");
  assert.equal((await run("???")).status, "invalid_header");
  assert.equal(
    (await run(encode({ ...sample, x402Version: 1 }))).status,
    "invalid_or_unsupported_challenge",
  );
  assert.equal(
    (
      await run(
        encode({ ...sample, resource: { url: "https://example.com/other" } }),
      )
    ).status,
    "resource_mismatch",
  );
  assert.equal((await run("", 302)).status, "no_challenge");
});
test("exact policy rejects one atomic unit over cap and detects mismatches", () => {
  const input = {
    ...sample,
    accepts: [
      quote,
      { ...quote, amount: "9007199254740994" },
      {
        ...quote,
        scheme: "other",
        network: "eip155:1",
        asset: terms.payTo,
        payTo: terms.asset,
        maxTimeoutSeconds: 61,
      },
    ],
  };
  const result = validate(row, input, limits);
  assert.deepEqual(result.matchingIndexes, [0]);
  assert.equal(result.paymentAuthorized, false);
  assert.equal(result.checks[1].catalogComparison, "differs");
  assert.deepEqual(result.checks[1].reasons, ["over_limit"]);
  assert.equal(result.checks[2].reasons.length, 5);
  assert.equal(
    validate(
      row,
      { ...input, resource: { url: "https://example.com/" } },
      limits,
    ).matchingIndexes.length,
    0,
  );
});
test("replay identifies the eight omitted positions", () => {
  const ranked = rankOptions(
    Array.from({ length: 12 }, (_, i) => ({ ...row, id: String(i) })),
    1000,
    { byUsage: true },
  )!;
  assert.equal(ranked.results.length, 4);
  assert.equal(
    ranked.decision.ranking.filter((r) => r.disposition === "outside_top_four")
      .length,
    8,
  );
});

import { route, normalized } from "../src/routes.js";
import { estimate } from "../src/compare.js";
const usdc = {
  ...quote,
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  amount: "7000",
};
const dual: Listing = {
  ...row,
  protocolEvidence: [
    { protocol: "x402", source: "Bazaar" },
    { protocol: "mpp", source: "MPP" },
  ],
  offers: [usdc, { ...usdc, payTo: "0x" + "c".repeat(40) }],
};
const selection = { protocol: "x402" as const, network: "Base", asset: "USDC" };
test("Base USDC is priced once across recipients and never uses the MPP range", () => {
  const selected = route(dual, selection)!;
  assert.equal(estimate(selected, 1000)?.total, "7 USDC");
  assert.equal(pricing(selected).warnings.length, 1);
  assert.equal(pricing(selected).estimateSource, "bazaar_x402_exact");
  assert.equal(
    estimate(route(dual, { protocol: "mpp" })!, 1000)?.total,
    "$7–$15",
  );
  assert.equal(route(dual, { ...selection, network: "Solana" }), null);
  assert.equal(route(dual, { ...selection, asset: "USDT" }), null);
  assert.equal(
    estimate(
      route(
        { ...dual, offers: [usdc, { ...usdc, amount: "10000" }] },
        selection,
      )!,
      1000,
    ),
    null,
  );
  assert.equal(
    estimate(route({ ...dual, offers: [] }, { protocol: "x402" })!, 1),
    null,
  );
});
test("exact decimals are pinned by chain and address", () => {
  const sol = {
    ...usdc,
    network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    amount: "9007199254740993",
  };
  assert.deepEqual(
    normalized([
      sol,
      { ...sol, asset: sol.asset.toLowerCase() },
      quote,
      { ...usdc, scheme: "other" },
    ]).map((o) => o.perRequest),
    ["9007199254.740993 USDC", null, null, null],
  );
});
test("fixed POST requires independent allowlist and confirmation, and reports live observations only on a challenge", async () => {
  const post = { ...dual, method: "POST", url: "https://api.exa.ai/search" };
  let calls = 0;
  const send = async (_url: URL, _signal: AbortSignal, body?: string) => {
    calls++;
    assert.equal(body, '{"query":"example","numResults":1}');
    return {
      status: 402,
      header: encode({
        ...sample,
        resource: { url: post.url },
        accepts: [usdc],
      }),
    };
  };
  await preflight(post, signal, send, post.url);
  await preflight(post, signal, send, "", true);
  await preflight({ ...post, url: row.url }, signal, send, row.url, true);
  assert.equal(calls, 0);
  const result = await preflight(post, signal, send, post.url, true);
  assert.equal(calls, 1);
  assert.equal(result.status, "challenge_observed");
  assert.ok("confidence" in result && result.confidence === "live_observed");
});

import { assess, compareChallenge } from "../src/payment-risk.js";
test("review boundaries, stale and undated offers never authorize payment", () => {
  const now = Date.parse("2026-12-18T00:00:00Z");
  const assessAt = (hours: number, timeout: number) =>
    assess(
      {
        ...dual,
        offersCapturedAt: new Date(now - hours * 3600000).toISOString(),
        offers: [{ ...usdc, maxTimeoutSeconds: timeout }],
      },
      now,
    );
  const fresh = assessAt(47, 300);
  assert.deepEqual(
    fresh.findings.map((f) => f.code),
    ["unverified_live"],
  );
  assert.equal(fresh.paymentAuthorized, false);
  assert.equal(fresh.liveVerified, false);
  assert.equal(fresh.trustScore, null);
  assert.equal(fresh.executionReadiness, "verification_required");
  assert.deepEqual(
    assessAt(48, 301).findings.map((f) => f.code),
    ["stale_terms", "long_timeout", "unverified_live"],
  );
  assert.ok(assess(dual).findings.some((f) => f.code === "unknown_age"));
  assert.ok(
    assess(dual).findings.some((f) => f.code === "multiple_recipients"),
  );
});
test("missing, incompatible, malformed and conflicting offers block readiness", () => {
  for (const offers of [
    [],
    [quote],
    [{ ...usdc, payTo: "bad" }],
    [usdc, { ...usdc, amount: "7001" }],
  ]) {
    const risk = assess({ ...dual, offers });
    assert.equal(risk.riskLevel, "high");
    assert.equal(risk.executionReadiness, "blocked");
    assert.equal(risk.paymentAuthorized, false);
  }
});
test("challenge comparison checks full offer including timeout and ignores EVM case", () => {
  const offers = [
    { ...usdc, payTo: usdc.payTo.toUpperCase().replace("0X", "0x") },
    { ...usdc, maxTimeoutSeconds: 301 },
    { ...usdc, amount: "1" },
    { ...usdc, network: "eip155:1" },
    { ...usdc, payTo: "0x" + "d".repeat(40) },
  ];
  assert.deepEqual(
    compareChallenge(dual, offers).map((c) => c.status),
    ["matches", "differs", "differs", "differs", "differs"],
  );
  assert.equal(
    compareChallenge({ ...dual, offers: [] }, offers)[0].status,
    "unknown",
  );
});
