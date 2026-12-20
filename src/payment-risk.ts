import { z } from "zod";
import type { Listing } from "./atlas.js";
import { normalized, warnings } from "./routes.js";
import { offer, addressIssues } from "./protocol.js";

export const riskSchema = z.object({
  riskLevel: z.enum(["moderate", "high"]),
  executionReadiness: z.enum(["blocked", "verification_required"]),
  findings: z.array(
    z.object({
      code: z.string(),
      severity: z.enum(["review", "block"]),
      message: z.string(),
    }),
  ),
  capturedAt: z.string().nullable(),
  liveVerified: z.literal(false),
  paymentAuthorized: z.literal(false),
  trustScore: z.null(),
});
type Risk = z.infer<typeof riskSchema>;
type Offer = z.infer<typeof offer>;
const key = (o: Offer) =>
  o.network +
  "/" +
  (o.network.startsWith("eip155:") ? o.asset.toLowerCase() : o.asset);
export function assess(row: Listing, now = Date.now()): Risk {
  const findings: Risk["findings"] = [];
  const add = (
    code: string,
    message: string,
    severity: "review" | "block" = "review",
  ) => findings.push({ code, message, severity });
  const offers = row.offers ?? [];
  const capturedAt = offers.length ? (row.offersCapturedAt ?? null) : null;
  if (!offers.length)
    add(
      "missing_terms",
      "No exact x402 payment terms available for this selection.",
      "block",
    );
  else {
    const age = now - Date.parse(capturedAt ?? "");
    if (!Number.isFinite(age) || age < 0)
      add("unknown_age", "Payment snapshot time is missing or invalid.");
    else if (age >= 48 * 3600000)
      add("stale_terms", "Advertised payment terms are at least 48 hours old.");
    for (const message of warnings(offers)) add("multiple_recipients", message);
    const timeout = Math.max(...offers.map((o) => o.maxTimeoutSeconds));
    if (timeout > 300)
      add(
        "long_timeout",
        "An offer lists a maximum timeout of " +
          timeout.toLocaleString("en-US") +
          " seconds, above the 300-second review threshold. Check the actual authorization window.",
      );
    const prices = new Map<string, string>();
    for (const o of offers) {
      if (prices.has(key(o)) && prices.get(key(o)) !== o.amount) {
        add(
          "conflicting_prices",
          "Offers disagree on the amount for the same network and asset.",
          "block",
        );
        break;
      }
      prices.set(key(o), o.amount);
    }
    if (normalized(offers).some((o) => !o.perRequest))
      add(
        "unsupported_terms",
        "Unknown token contract, network or payment scheme. Units cannot be confirmed.",
        "block",
      );
    if (offers.some((o) => addressIssues(o).includes("invalid_address_format")))
      add(
        "invalid_address",
        "Invalid token or recipient address format.",
        "block",
      );
  }
  add(
    "unverified_live",
    "No live verification. Check current terms and independently verify the recipient.",
  );
  const blocked = findings.some((f) => f.severity === "block");
  return {
    riskLevel: blocked ? "high" : "moderate",
    executionReadiness: blocked ? "blocked" : "verification_required",
    findings,
    capturedAt,
    liveVerified: false,
    paymentAuthorized: false,
    trustScore: null,
  };
}

// Compare only the challenge returned by this preflight, never client-supplied data.
export function compareChallenge(row: Listing, accepts: Offer[]) {
  const offers = row.offers ?? [];
  return accepts.map((o, index) => {
    const candidates = offers.filter(
      (a) => key(a) === key(o) && a.scheme === o.scheme,
    );
    const recipient = (a: Offer) =>
      a.network.startsWith("eip155:") ? a.payTo.toLowerCase() : a.payTo;
    const exact = candidates.some(
      (a) =>
        recipient(a) === recipient(o) &&
        a.amount === o.amount &&
        a.maxTimeoutSeconds === o.maxTimeoutSeconds,
    );
    return {
      index,
      status: exact ? "matches" : !offers.length ? "unknown" : "differs",
    };
  });
}
