import type { Listing } from "./atlas.js";
import { estimate } from "./compare.js";

const money =
  /(?:\$\s*([\d,]+(?:\.\d+)?)\s*(USDC|USD)?\b|\b([\d,]+(?:\.\d+)?)\s*(USDC|USD)\b)/i;
export function budgetFor(q: string) {
  if (
    /\b(?:swap|send|transfer|convert)\b/i.test(q) &&
    !/budget|under|at most|within|limit/i.test(q)
  )
    return;
  const m = q.match(money);
  if (!m) return;
  const amount = m[1] ?? m[3];
  if (!/^\d+(?:,\d{3})*(?:\.\d+)?$/.test(amount)) return;
  const asset = (m[2] ?? m[4] ?? "USD").toUpperCase();
  return { amount: amount.replaceAll(",", ""), asset };
}
export const preferUsage = (q: string) =>
  /\b(?:proven usage|prioriti[sz]e (?:observed )?(?:usage|activity|calls)|most used|popular|widely used|high usage)\b/i.test(
    q,
  );
export function discoveryTask(q: string) {
  const cleaned = q
    .replace(money, " ")
    .replace(/\b\d[\d,]*k?\s*(calls?|requests?|queries)\b/gi, " ")
    .replace(
      /\b(?:my budget is|budget of|budget|under|up to|at most|prioriti[sz]e|proven usage|usage|most used|popular|for my (?:ai )?agent|with|for|per|within|limit|recommend|please|best)\b/gi,
      " ",
    )
    .replace(/[?.!,·]/g, " ")
    .trim();
  return cleaned;
}
function above(a: string, b: string) {
  const scale = Math.max(
    a.split(".")[1]?.length ?? 0,
    b.split(".")[1]?.length ?? 0,
  );
  const units = (n: string) => {
    const [whole, decimal = ""] = n.split(".");
    return BigInt(whole + decimal.padEnd(scale, "0"));
  };
  return units(a) > units(b);
}
export function recommend<T extends Listing>(
  rows: T[],
  question: string,
  count: number,
  quoteFor = (row: T) => estimate(row, count),
) {
  return rankOptions(
    rows,
    count,
    { budget: budgetFor(question), byUsage: preferUsage(question) },
    quoteFor,
  );
}

export function rankOptions<T extends Listing>(
  rows: T[],
  count: number,
  {
    budget,
    byUsage,
  }: { budget?: { amount: string; asset: string }; byUsage: boolean },
  quoteFor = (row: T) => estimate(row, count),
) {
  const options = rows.map((row) => {
    const quote = quoteFor(row);
    const usd = quote?.total.match(/^\$([.\d]+)(?:–\$([.\d]+))?$/);
    const fixed = quote?.total.match(/^([.\d]+) (USD|USDC)$/);
    const low = usd?.[1] ?? fixed?.[1];
    const high = usd?.[2] ?? low;
    const fit = !budget
      ? "No cap"
      : !low ||
          !high ||
          quote?.conditional ||
          (usd ? "USD" : fixed?.[2]) !== budget.asset ||
          above(low, high)
        ? "Unverified"
        : above(low, budget.amount)
          ? "Over budget"
          : above(high, budget.amount)
            ? "May exceed budget"
            : "Within budget";
    const o = row.observation;
    const evidence = o
      ? o.calls30d.toLocaleString("en-US") +
        " calls from " +
        o.payers30d.toLocaleString("en-US") +
        " payers in 30 days · Bazaar " +
        o.observedAt.slice(0, 10)
      : "No recorded usage data";
    const name = row.provider + " " + new URL(row.url).pathname;
    const rate = quote
      ? quote.total + " (" + quote.basis + ")"
      : "No comparable per-call price";
    return { row, fit, name, rate, evidence };
  });
  const order = [
    "Within budget",
    "May exceed budget",
    "Unverified",
    "Over budget",
    "No cap",
  ];
  options.sort(
    (a, b) =>
      order.indexOf(a.fit) - order.indexOf(b.fit) ||
      (byUsage
        ? (b.row.observation?.calls30d ?? -1) -
          (a.row.observation?.calls30d ?? -1)
        : 0),
  );
  const top = options[0];
  if (!top) return;
  const cap = budget ? budget.amount + " " + budget.asset : "";
  const volume = count.toLocaleString("en-US") + " calls";
  const answer =
    top.fit === "Over budget"
      ? "Every priced match exceeds " + cap + " for " + volume + "."
      : top.fit === "Unverified"
        ? "I can’t confirm a match within " +
          cap +
          " for " +
          volume +
          ". Check " +
          top.name +
          " first."
        : top.fit === "May exceed budget"
          ? top.name +
            " could cost " +
            top.rate +
            " for " +
            volume +
            ". It may exceed " +
            cap +
            ". No match is confirmed within budget."
          : "I’d start with " +
            top.name +
            (budget ? " at " + top.rate + " for " + volume : "") +
            ".";
  const basis =
    "Scout matched the task. Atlas compared " +
    volume +
    " before fees. " +
    (budget ? "Budget fit comes first. " : "") +
    (byUsage
      ? "Higher observed call counts break ties."
      : "Ties keep the shortlist order.");
  const reason =
    top.fit === "May exceed budget"
      ? "The low estimate fits, but the high estimate exceeds the cap."
      : top.fit === "Within budget"
        ? "Even the high estimate fits the cap before fees."
        : top.fit === "Unverified"
          ? "No comparable per-request rate confirms the cap."
          : top.fit === "Over budget"
            ? "Even the low estimate exceeds the cap."
            : byUsage
              ? "Usage is ranked only where observed."
              : "The first result follows Scout’s task ranking.";
  // Compare with the busiest visible alternative, keeping each operation distinct.
  const rival = options
    .slice(1, 4)
    .sort(
      (a, b) =>
        (b.row.observation?.calls30d ?? -1) -
        (a.row.observation?.calls30d ?? -1),
    )[0];
  const tradeoff =
    rival &&
    (() => {
      const calls = rival.row.observation?.calls30d;
      const lead = top.row.observation?.calls30d;
      const activity =
        calls == null
          ? " has no recorded usage"
          : " recorded " +
            calls.toLocaleString("en-US") +
            " calls" +
            (lead != null && calls > lead ? ", more than " + top.name : "");
      const contrast =
        rival.fit === "Unverified"
          ? "we can’t verify a per-call price in " +
            budget?.asset +
            " for that endpoint"
          : rival.fit === "Over budget"
            ? "its estimate exceeds the cap"
            : rival.fit === "May exceed budget"
              ? "its upper estimate exceeds the cap"
              : rival.fit === "Within budget"
                ? "it also fits at " + rival.rate
                : "its estimate is " + rival.rate;
      return (
        rival.name +
        activity +
        " in the 30-day snapshot. " +
        contrast[0].toUpperCase() +
        contrast.slice(1) +
        "."
      );
    })();
  return {
    answer,
    results: options.slice(0, 4).map((x) => x.row),
    decision: {
      priorities: [
        ...(budget ? ["budget_fit"] : []),
        ...(byUsage ? ["observed_calls_30d_desc"] : []),
        "original_shortlist_order",
      ],
      considered: options.length,
      resultLimit: 4,
      ranking: options.map((opt, i) => ({
        id: opt.row.id,
        provider: opt.row.provider,
        path: new URL(opt.row.url).pathname,
        rank: i + 1,
        fit: opt.fit,
        observedCalls30d: opt.row.observation?.calls30d ?? null,
        originalPosition: rows.indexOf(opt.row) + 1,
        disposition: i < 4 ? "shown" : "outside_top_four",
        reason:
          i === 0
            ? "highest_ranked"
            : opt.fit !== top.fit
              ? "lower_budget_fit"
              : byUsage &&
                  opt.row.observation?.calls30d !==
                    top.row.observation?.calls30d
                ? "lower_or_missing_usage"
                : "shortlist_order",
      })),
      tradeoff,
      cap: budget ? cap : undefined,
      basis,
      reason,
      confidence:
        !top.row.observation ||
        !top.row.observation.calls30d ||
        !["Within budget", "No cap"].includes(top.fit)
          ? "Limited"
          : "Moderate",
      note: "Estimates exclude fees. Usage is partial and doesn’t establish reliability. Unknown units and other currencies cannot confirm a budget.",
      options: options.slice(0, 4).map(({ name, fit, rate, evidence }) => ({
        name,
        fit,
        rate,
        evidence,
      })),
    },
  };
}

// A declaration only. No catalog-supplied text is interpolated as executable code.
export function requestExample(row: Listing) {
  const body = /^(POST|PUT|PATCH)$/i.test(row.method);
  return [
    "// Verify parameters, authorization and payment requirements before calling.",
    "async function request({ headers = {}, query = {}" +
      (body ? ", body" : "") +
      " } = {}) {",
    "  const url = new URL(" + JSON.stringify(row.url) + ");",
    "  url.search = new URLSearchParams(query).toString();",
    "  const response = await fetch(url, {",
    "    method: " + JSON.stringify(row.method) + ",",
    ...(body
      ? [
          '    headers: { "Content-Type": "application/json", ...headers },',
          "    body: JSON.stringify(body),",
        ]
      : ["    headers,"]),
    '    redirect: "error",',
    "  });",
    "  if (response.status === 402) {",
    "    // x402 v2. Inspect and validate terms before any separately authorized payment.",
    '    return { paymentRequired: true, challenge: response.headers.get("PAYMENT-REQUIRED") };',
    "  }",
    '  if (!response.ok) throw new Error("HTTP " + response.status);',
    "  return response;",
    "}",
  ].join("\n");
}
