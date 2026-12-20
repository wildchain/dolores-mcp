import type { Listing } from "./atlas.js";

export function callCount(question: string) {
  const number = question.match(
    /\b(\d{1,3}(?:,\d{3})+|\d+)\s*(k)?\s*(?:calls?|requests?|queries)\b/i,
  );
  if (!number) return null;
  const n = Number(number[1].replaceAll(",", "")) * (number[2] ? 1000 : 1);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
function multiply(amount: string, count: number) {
  const places = amount.split(".")[1]?.length ?? 0;
  const digits = (BigInt(amount.replace(".", "")) * BigInt(count))
    .toString()
    .padStart(places + 1, "0");
  return places
    ? (digits.slice(0, -places) + "." + digits.slice(-places)).replace(
        /\.?0+$/,
        "",
      )
    : digits;
}
export function estimate(row: Listing, count: number) {
  const hint = row.mppHint
    ?.trim()
    .match(
      /^\$(\d+(?:\.\d+)?)\s*(?:[–-]\s*\$(\d+(?:\.\d+)?))?\s+per (?:call|request)$/i,
    );
  if (hint)
    return {
      total:
        "$" +
        multiply(hint[1], count) +
        (hint[2] ? "–$" + multiply(hint[2], count) : ""),
      basis: "MPP · per request",
      conditional: false,
    };
  if (
    row.mppRate &&
    !row.mppHint &&
    ["call", "request"].includes(row.mppRate.unit)
  )
    return {
      total: multiply(row.mppRate.amount, count) + " tokens",
      basis:
        "MPP · " +
        row.mppRate.method +
        " " +
        row.mppRate.asset.slice(0, 8) +
        "…" +
        row.mppRate.asset.slice(-4),
      conditional: false,
    };
  const price = row.price?.match(/^(\d+(?:\.\d+)?) (USDC|USD)$/);
  if (
    !price ||
    row.mppHint ||
    !["unknown", "request", "call", "per_request", "per_call"].includes(
      row.billingUnit ?? "unknown",
    )
  )
    return null;
  const conditional = !row.billingUnit || row.billingUnit === "unknown";
  return {
    total: multiply(price[1], count) + " " + price[2],
    basis: row.x402Scoped
      ? "Bazaar · x402 advertised exact payment per request"
      : conditional
        ? "Circle · if billed per call"
        : "Circle · per call",
    conditional,
  };
}

export const webTask = (q: string) =>
  /\b(?:web|internet|online) search|search (?:the )?(?:web|internet)\b/i.test(
    q,
  );
export function webMatch(row: Listing) {
  const path = new URL(row.url).pathname;
  const desc = row.description + " " + (row.mppDescription ?? "");
  return (
    /search/i.test(path) &&
    /web[ -]search|search (?:the )?web|search[ /-]web|google search|search engine/i.test(
      desc + " " + path,
    ) &&
    !/chat with web search|news.ticker.summary/i.test(desc + " " + path)
  );
}
const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
export function providerFilter(
  question: string,
  previous: string | undefined,
  rows: Listing[],
) {
  const match = question
    .trim()
    .replace(/[?.!]+$/, "")
    .match(/^(?:(.*?)\s+)?(?:only|by|from|just|use)\s+([\w .-]+)$/i);
  if (!match) return;
  const provider = normalize(match[2]);
  const found = rows.some((r) => normalize(r.provider) === provider);
  if (!found && (!previous || match[1] || !/^(only|by|just) /i.test(question)))
    return;
  return {
    query: match[1] || previous || match[2],
    provider: match[2],
    accepts: (r: Listing) => normalize(r.provider) === provider,
  };
}
export function compareSummary(rows: Listing[], count: number) {
  const considered = rows.filter((r) => r.observation);
  const most = [...considered].sort(
    (a, b) => b.observation!.calls30d - a.observation!.calls30d,
  )[0];
  const prices = rows
    .filter((r) => /^\d+(?:\.\d+)? USDC$/.test(r.price ?? ""))
    .sort((a, b) => parseFloat(a.price!) - parseFloat(b.price!));
  const best = rows[0];
  const name = (r: Listing) => r.provider + " " + new URL(r.url).pathname;
  const missing = [];
  if (considered.length < rows.length) missing.push("activity");
  if (rows.some((r) => !estimate(r, count) || estimate(r, count)?.conditional))
    missing.push("confirmed per-call rates");
  if (rows.some((r) => r.trust == null)) missing.push("trust assessments");
  return {
    task: best ? name(best) : null,
    most: most
      ? name(most) +
        " · " +
        most.observation!.calls30d.toLocaleString("en-US") +
        " calls from " +
        most.observation!.payers30d.toLocaleString("en-US") +
        " payers over 30 days"
      : null,
    lowest:
      prices.length > 1 ? name(prices[0]) + " · " + prices[0].price : null,
    missing,
    count,
  };
}
