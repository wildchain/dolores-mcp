// Public entry point for the 17-tool profile, which only accepts loopback
// traffic. Starts the MCP server on 127.0.0.1 and forwards POST /mcp to it.
//
//   MCP_ACCESS=open | token   required, so exposure is always a decision
//   MCP_TOKEN                 required when MCP_ACCESS=token (16+ characters)
//   CLIENT_IP_HEADER          header set by YOUR proxy (Fly: fly-client-ip,
//                             Caddy: x-real-ip). Used only when it holds one
//                             valid IP. Unset: use the socket address.
//   PER_IP_PER_MINUTE         default 60, positive whole number
//   RATE_LIMIT_MAX_ENTRIES    default 10000, positive whole number
import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { isIP } from "node:net";
import { parseEnv } from "node:util";

const env = process.env;
const PORT = Number(env.PORT ?? 8787);
const INNER = Number(env.INNER_PORT ?? 8789);
const MAX_BODY = 1_000_000;
const ipHeader = env.CLIENT_IP_HEADER?.toLowerCase();
const access = env.MCP_ACCESS;

function fail(message) {
  console.error("[gateway]", message);
  process.exit(1);
}

function positiveInt(name, raw, fallback) {
  if (raw === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)))
    fail(`${name} must be a positive whole number`);
  return Number(raw);
}

function envLocalHasFireworksKey() {
  if (!existsSync(".env.local")) return false;
  try {
    return Boolean(parseEnv(readFileSync(".env.local", "utf8")).FIREWORKS_API_KEY);
  } catch {
    return true; // unreadable or malformed: fail closed
  }
}

const LIMIT = positiveInt("PER_IP_PER_MINUTE", env.PER_IP_PER_MINUTE, 60);
const MAX_ENTRIES = positiveInt("RATE_LIMIT_MAX_ENTRIES", env.RATE_LIMIT_MAX_ENTRIES, 10_000);

if (access !== "open" && access !== "token") fail("Set MCP_ACCESS to open or token");
if (access === "token" && (env.MCP_TOKEN ?? "").length < 16) fail("MCP_TOKEN must be at least 16 characters");
if (access === "open") {
  if (env.FIREWORKS_API_KEY) fail("Refusing open access with FIREWORKS_API_KEY set: anyone could spend it");
  if (env.DOLORES_MCP_EMBEDDINGS !== undefined && env.DOLORES_MCP_EMBEDDINGS !== "local")
    fail("Refusing open access with DOLORES_MCP_EMBEDDINGS other than local: anyone could spend the embedding key");
  if (env.DOLORES_MCP_EMBEDDING_API_KEY)
    fail("Refusing open access with DOLORES_MCP_EMBEDDING_API_KEY set: anyone could spend it");
  if (envLocalHasFireworksKey())
    fail("Refusing open access: .env.local sets FIREWORKS_API_KEY, anyone could spend it");
}

const childEnv = {
  ...env,
  HOST: "127.0.0.1",
  PORT: String(INNER),
  DOLORES_CHAT: "on",
  DOLORES_MCP_DEMO_ASSESSMENTS: "off",
  DOLORES_MCP_REFRESH_SECONDS: "0",
  DOLORES_MCP_MAX_REQUESTS_PER_MINUTE: env.DOLORES_MCP_MAX_REQUESTS_PER_MINUTE ?? "600",
};
// Hosted callers never trigger outbound provider requests.
for (const key of ["MCP_TOKEN", "DOLORES_MCP_PREFLIGHT_URLS", "DOLORES_MCP_PREFLIGHT_POST_URLS"]) delete childEnv[key];

const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { env: childEnv, stdio: "inherit" });
child.on("exit", (code) => process.exit(code || 1)); // let the platform restart both
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {
  child.kill(signal);
  process.exit(0);
});

const digest = (s) => createHash("sha256").update(s).digest();
const expected = digest("Bearer " + env.MCP_TOKEN);
const hits = new Map();
setInterval(() => hits.clear(), 60_000).unref();

function send(res, status, message, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

function forward(res, path, body, headers) {
  const upstream = http.request(
    { host: "127.0.0.1", port: INNER, path, method: body ? "POST" : "GET", headers, timeout: 60_000 },
    (reply) => {
      res.writeHead(reply.statusCode ?? 502, { "content-type": reply.headers["content-type"] ?? "application/json" });
      reply.on("error", () => res.destroy());
      reply.pipe(res);
    },
  );
  upstream.on("timeout", () => upstream.destroy(new Error("timeout")));
  upstream.on("error", () => (res.headersSent ? res.destroy() : send(res, 503, "Starting up or unavailable, retry shortly")));
  res.on("close", () => upstream.destroy());
  upstream.end(body);
}

function clientIp(req) {
  if (ipHeader) {
    const value = req.headers[ipHeader];
    if (typeof value === "string") {
      const ip = value.trim();
      if (isIP(ip)) return normalizeIp(ip);
    }
  }
  return normalizeIp(req.socket.remoteAddress ?? "unknown");
}

function normalizeIp(ip) {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  return mapped ? mapped[1] : ip;
}

function rateKey(ip) {
  return isIP(ip) === 6 ? ipv6Prefix64(ip) + "::/64" : ip;
}

function ipv6Prefix64(ip) {
  let addr = ip.split("%")[0];
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (v4) {
    const hi = ((Number(v4[1]) << 8) | Number(v4[2])).toString(16);
    const lo = ((Number(v4[3]) << 8) | Number(v4[4])).toString(16);
    addr = addr.slice(0, v4.index) + hi + ":" + lo;
  }
  const [head, tail] = addr.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail === undefined ? null : tail ? tail.split(":") : [];
  const groups = tailGroups === null
    ? headGroups
    : [...headGroups, ...Array(8 - headGroups.length - tailGroups.length).fill("0"), ...tailGroups];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "").toLowerCase()).join(":");
}

async function handle(req, res) {
  const path = (req.url ?? "/").split("?")[0];
  if (path === "/health" && req.method === "GET") return forward(res, "/health", null, {});
  if (path !== "/mcp") return send(res, 404, "Not found. The MCP endpoint is POST /mcp");
  if (req.method !== "POST") return send(res, 405, "Use POST", { allow: "POST" });

  const key = rateKey(clientIp(req));
  let used = hits.get(key);
  if (used === undefined) {
    if (hits.size >= MAX_ENTRIES) return send(res, 429, "Rate limited, retry in a minute", { "retry-after": "60" });
    used = 0;
  }
  used += 1;
  hits.set(key, used);
  if (used > LIMIT) return send(res, 429, "Rate limited, retry in a minute", { "retry-after": "60" });
  if (access === "token" && !timingSafeEqual(digest(req.headers.authorization ?? ""), expected))
    return send(res, 401, "Missing or invalid token", { "www-authenticate": "Bearer" });

  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) return send(res, 413, "Body too large", { connection: "close" });
      chunks.push(chunk);
    }
  } catch {
    return res.destroy(); // client disconnected mid-upload
  }
  const headers = { "content-type": "application/json", accept: req.headers.accept ?? "application/json, text/event-stream" };
  if (req.headers["mcp-protocol-version"]) headers["mcp-protocol-version"] = req.headers["mcp-protocol-version"];
  forward(res, "/mcp", Buffer.concat(chunks), { ...headers, "content-length": size });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error("[gateway] request failed:", err instanceof Error ? err.message : err);
    if (res.headersSent) return res.destroy();
    try {
      send(res, 500, "Internal server error");
    } catch {
      res.destroy();
    }
  });
});
server.requestTimeout = 30_000;
server.listen(PORT, "0.0.0.0", () => console.error(`[gateway] access=${access} port=${PORT}`));
