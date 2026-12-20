import { compareChallenge } from "./payment-risk.js";
import { normalized, warnings } from "./routes.js";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { safeUrl, type Listing } from "./atlas.js";
import { challenge } from "./protocol.js";

const blocked = new BlockList();
for (const cidr of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
]) {
  const [address, bits] = cidr.split("/");
  blocked.addSubnet(address, Number(bits));
}
export function publicAddress(address: string) {
  return isIP(address) === 4 && !blocked.check(address);
}
type Reply = { status: number; header?: string };
const reviewedSearch = "https://api.exa.ai/search";
async function getChallenge(
  url: URL,
  signal: AbortSignal,
  body?: string,
): Promise<Reply> {
  // Resolve once and pin the socket while retaining hostname verification and SNI.
  const addresses = await lookup(url.hostname, { family: 4, all: true });
  if (!addresses.length || addresses.some((a) => !publicAddress(a.address)))
    throw Error("Blocked address");
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: body ? "POST" : "GET",
        headers: body
          ? {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(body),
            }
          : undefined,
        agent: false,
        family: 4,
        signal,
        maxHeaderSize: 32768,
        lookup: (_host, _opts, cb) => cb(null, addresses[0].address, 4),
      },
      (res) => {
        const headers = res.headersDistinct["payment-required"];
        resolve({
          status: res.statusCode ?? 0,
          header: headers?.length === 1 ? headers[0] : undefined,
        });
        res.destroy();
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
export function eligibility(
  row: Listing,
  allowed = (row.method === "POST"
    ? process.env.DOLORES_MCP_PREFLIGHT_POST_URLS
    : process.env.DOLORES_MCP_PREFLIGHT_URLS) ?? "",
) {
  if (
    (row.method !== "GET" &&
      !(row.method === "POST" && row.url === reviewedSearch)) ||
    !safeUrl(row.url)
  )
    return "unsupported_method_or_url";
  const u = new URL(row.url);
  if (
    u.port ||
    isIP(u.hostname) ||
    u.hostname.startsWith("[") ||
    !u.hostname.includes(".") ||
    u.href !== row.url
  )
    return "unsupported_host_or_path";
  if (
    !allowed
      .split(",")
      .map((s) => s.trim())
      .includes(row.url)
  )
    return "not_allowlisted";
  return null;
}
export async function preflight(
  row: Listing,
  signal: AbortSignal,
  send = getChallenge,
  allowed?: string,
  confirmPost = false,
) {
  const denied =
    eligibility(row, allowed) ??
    (row.method === "POST" && !confirmPost
      ? "post_confirmation_required"
      : null);
  const body =
    row.method === "POST"
      ? JSON.stringify({ query: "example", numResults: 1 })
      : undefined;
  if (denied) return { status: "blocked", reason: denied };
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(6000)]);
  try {
    const { status: httpStatus, header } = await Promise.race([
      send(new URL(row.url), deadline, body),
      new Promise<never>((_, reject) =>
        deadline.addEventListener("abort", () => reject(Error("Stopped")), {
          once: true,
        }),
      ),
    ]);
    const info = { httpStatus, observedAt: new Date().toISOString() };
    if (httpStatus !== 402) return { ...info, status: "no_challenge" };
    if (
      !header ||
      header.length > 24576 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(header)
    )
      return { ...info, status: "invalid_header" };
    const bytes = Buffer.from(header, "base64");
    if (
      bytes.toString("base64").replace(/=+$/, "") !== header.replace(/=+$/, "")
    )
      return { ...info, status: "invalid_header" };
    let raw: unknown;
    try {
      raw = JSON.parse(bytes.toString("utf8"));
    } catch {
      return { ...info, status: "invalid_json" };
    }
    const parsed = challenge.safeParse(raw);
    if (!parsed.success)
      return { ...info, status: "invalid_or_unsupported_challenge" };
    if (parsed.data.resource.url !== row.url)
      return { ...info, status: "resource_mismatch" };
    return {
      ...info,
      status: "challenge_observed",
      catalogComparison: compareChallenge(row, parsed.data.accepts),
      confidence: "live_observed",
      normalizedOffers: normalized(parsed.data.accepts),
      warnings: warnings(parsed.data.accepts),
      challenge: parsed.data,
    };
  } catch {
    return {
      status: deadline.aborted ? "cancelled_or_timeout" : "request_failed",
    };
  }
}
