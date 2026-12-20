import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const GATEWAY = fileURLToPath(new URL("../deploy/gateway.mjs", import.meta.url));
const MODULES = fileURLToPath(new URL("../node_modules", import.meta.url));

// Fake MCP server: echoes the request headers and whether MCP_TOKEN reached it.
const FAKE_SERVER = `
import http from "node:http";
const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === "POST" && req.url === "/mcp") {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        ok: true,
        host: process.env.HOST,
        mcpToken: process.env.MCP_TOKEN ?? null,
        authorization: req.headers.authorization ?? null,
        headers: Object.keys(req.headers).sort(),
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    return;
  }
  res.writeHead(404).end();
});
server.listen(Number(process.env.PORT), process.env.HOST ?? "127.0.0.1");
`;

// Preload that makes the gateway's upstream request throw on a sentinel header.
const FAULT = `
import http from "node:http";
const request = http.request;
http.request = function (...args) {
  const options = args[0];
  const headers = options && typeof options === "object" ? options.headers : undefined;
  if (headers && headers["mcp-protocol-version"] === "inject-fault") throw new Error("injected fault");
  return request.apply(this, args);
};
`;

const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const RPC = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });

const dirs: string[] = [];
const children: ChildProcess[] = [];

after(async () => {
  await Promise.all(children.map(stop));
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

function makeDir(envLocal?: string, fault = false): string {
  const dir = mkdtempSync(join(tmpdir(), "dolores-gateway-"));
  dirs.push(dir);
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "index.ts"), FAKE_SERVER);
  symlinkSync(MODULES, join(dir, "node_modules"), "dir");
  if (envLocal !== undefined) writeFileSync(join(dir, ".env.local"), envLocal);
  if (fault) writeFileSync(join(dir, "fault.mjs"), FAULT);
  return dir;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function freePorts(count: number): Promise<number[]> {
  const ports = new Set<number>();
  while (ports.size < count) ports.add(await freePort());
  return [...ports];
}

function baseEnv(port: number, inner: number, extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    PORT: String(port),
    INNER_PORT: String(inner),
    ...extra,
  };
}

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: string };

function request(port: number, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let response: http.IncomingMessage | undefined;
    const chunks: Buffer[] = [];
    const done = () => {
      if (settled) return;
      settled = true;
      resolve({
        status: response?.statusCode ?? 0,
        headers: response?.headers ?? {},
        body: Buffer.concat(chunks).toString("utf8"),
      });
    };
    const req = http.request(
      { host: "127.0.0.1", port, method: opts.method ?? "POST", path: opts.path ?? "/mcp", headers: opts.headers, agent: false },
      (res) => {
        response = res;
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", done);
        res.on("close", done);
      },
    );
    req.on("error", (err) => {
      if (settled) return;
      if (response) return done();
      settled = true;
      reject(err);
    });
    req.end(opts.body);
  });
}

async function waitForHealth(port: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const reply = await request(port, { method: "GET", path: "/health" });
      if (reply.status === 200) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("gateway health check timed out");
}

type Started = { child: ChildProcess; port: number; stderr: () => string };

async function startGateway(opts: { env?: Record<string, string>; envLocal?: string; fault?: boolean } = {}): Promise<Started> {
  const dir = makeDir(opts.envLocal, opts.fault);
  const [port, inner] = await freePorts(2);
  const child = spawn(
    process.execPath,
    [...(opts.fault ? ["--import", join(dir, "fault.mjs")] : []), GATEWAY],
    {
      cwd: dir,
      env: baseEnv(port, inner, { MCP_ACCESS: "open", ...opts.env }),
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  children.push(child);
  let err = "";
  child.stderr!.on("data", (chunk: Buffer) => {
    err += chunk.toString();
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("gateway did not start: " + err)), 15_000);
    child.stderr!.on("data", () => {
      if (err.includes("[gateway] access=")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`gateway exited with ${code}: ${err}`));
    });
  });
  await waitForHealth(port);
  return { child, port, stderr: () => err };
}

async function startRefused(opts: { env?: Record<string, string>; envLocal?: string }): Promise<{ code: number | null; stderr: string }> {
  const dir = makeDir(opts.envLocal);
  const [port, inner] = await freePorts(2);
  const child = spawn(process.execPath, [GATEWAY], {
    cwd: dir,
    env: baseEnv(port, inner, opts.env ?? {}),
    stdio: ["ignore", "ignore", "pipe"],
  });
  let err = "";
  child.stderr!.on("data", (chunk: Buffer) => {
    err += chunk.toString();
  });
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(-1);
    }, 10_000);
    child.once("exit", (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });
  return { code, stderr: err };
}

test("refuses to start on unsafe or invalid settings", async () => {
  const cases: Array<{ name: string; env?: Record<string, string>; envLocal?: string; message: RegExp }> = [
    { name: "no MCP_ACCESS", env: {}, message: /MCP_ACCESS/ },
    { name: "15-character token", env: { MCP_ACCESS: "token", MCP_TOKEN: "a".repeat(15) }, message: /MCP_TOKEN/ },
    { name: "open with FIREWORKS_API_KEY", env: { MCP_ACCESS: "open", FIREWORKS_API_KEY: "fw" }, message: /FIREWORKS_API_KEY/ },
    { name: "open with remote embeddings", env: { MCP_ACCESS: "open", DOLORES_MCP_EMBEDDINGS: "openai" }, message: /DOLORES_MCP_EMBEDDINGS/ },
    { name: "open with embedding API key", env: { MCP_ACCESS: "open", DOLORES_MCP_EMBEDDING_API_KEY: "ek" }, message: /DOLORES_MCP_EMBEDDING_API_KEY/ },
    { name: "open with FIREWORKS_API_KEY in .env.local", env: { MCP_ACCESS: "open" }, envLocal: "FIREWORKS_API_KEY=fw\n", message: /\.env\.local/ },
    { name: "zero per-IP limit", env: { MCP_ACCESS: "open", PER_IP_PER_MINUTE: "0" }, message: /PER_IP_PER_MINUTE/ },
    { name: "fractional per-IP limit", env: { MCP_ACCESS: "open", PER_IP_PER_MINUTE: "1.5" }, message: /PER_IP_PER_MINUTE/ },
    { name: "negative per-IP limit", env: { MCP_ACCESS: "open", PER_IP_PER_MINUTE: "-5" }, message: /PER_IP_PER_MINUTE/ },
    { name: "empty per-IP limit", env: { MCP_ACCESS: "open", PER_IP_PER_MINUTE: "" }, message: /PER_IP_PER_MINUTE/ },
    { name: "zero table size", env: { MCP_ACCESS: "open", RATE_LIMIT_MAX_ENTRIES: "0" }, message: /RATE_LIMIT_MAX_ENTRIES/ },
    { name: "non-numeric table size", env: { MCP_ACCESS: "open", RATE_LIMIT_MAX_ENTRIES: "lots" }, message: /RATE_LIMIT_MAX_ENTRIES/ },
  ];
  for (const c of cases) {
    const { code, stderr } = await startRefused({ env: c.env, envLocal: c.envLocal });
    assert.equal(code, 1, `${c.name}: ${stderr}`);
    assert.match(stderr, c.message, c.name);
    assert.doesNotMatch(stderr, /access=/, c.name);
  }
});

test("token mode rejects a missing or wrong token and accepts the right one", async () => {
  const token = "s".repeat(32);
  const gw = await startGateway({ env: { MCP_ACCESS: "token", MCP_TOKEN: token, DOLORES_MCP_EMBEDDINGS: "local" } });
  const missing = await request(gw.port, { headers: MCP_HEADERS, body: RPC });
  assert.equal(missing.status, 401);
  const wrong = await request(gw.port, { headers: { ...MCP_HEADERS, authorization: "Bearer " + "x".repeat(32) }, body: RPC });
  assert.equal(wrong.status, 401);
  const right = await request(gw.port, { headers: { ...MCP_HEADERS, authorization: "Bearer " + token }, body: RPC });
  assert.equal(right.status, 200);
});

test("rejects unsupported methods, unknown paths and oversized bodies", async () => {
  const gw = await startGateway();
  assert.equal((await request(gw.port, { method: "GET", path: "/health" })).status, 200);
  assert.equal((await request(gw.port, { method: "GET", path: "/mcp" })).status, 405);
  assert.equal((await request(gw.port, { method: "POST", path: "/nope", headers: MCP_HEADERS, body: RPC })).status, 404);
  const big = await request(gw.port, { headers: MCP_HEADERS, body: JSON.stringify({ pad: "x".repeat(1_000_000) }) });
  assert.equal(big.status, 413);
  assert.equal((await request(gw.port, { headers: MCP_HEADERS, body: RPC })).status, 200);
});

test("returns 429 for the request after the per-IP limit", async () => {
  const gw = await startGateway({ env: { PER_IP_PER_MINUTE: "2" } });
  assert.equal((await request(gw.port, { headers: MCP_HEADERS, body: RPC })).status, 200);
  assert.equal((await request(gw.port, { headers: MCP_HEADERS, body: RPC })).status, 200);
  const third = await request(gw.port, { headers: MCP_HEADERS, body: RPC });
  assert.equal(third.status, 429);
  assert.equal(third.headers["retry-after"], "60");
});

test("uses CLIENT_IP_HEADER only when it holds a single valid IP", async () => {
  const gw = await startGateway({ env: { PER_IP_PER_MINUTE: "1", CLIENT_IP_HEADER: "x-client-ip" } });
  const post = (ip?: string) =>
    request(gw.port, { headers: { ...MCP_HEADERS, ...(ip === undefined ? {} : { "x-client-ip": ip }) }, body: RPC });
  assert.equal((await post("203.0.113.1")).status, 200);
  assert.equal((await post("203.0.113.1")).status, 429);
  assert.equal((await post("203.0.113.2")).status, 200);
  // A list is not a single IP: both requests fall back to the socket address.
  assert.equal((await post("203.0.113.2, 203.0.113.3")).status, 200);
  assert.equal((await post("not-an-ip")).status, 429);
});

test("groups IPv6 clients by /64 and normalises IPv4-mapped addresses", async () => {
  const gw = await startGateway({ env: { PER_IP_PER_MINUTE: "1", CLIENT_IP_HEADER: "x-client-ip" } });
  const post = (ip: string) => request(gw.port, { headers: { ...MCP_HEADERS, "x-client-ip": ip }, body: RPC });
  assert.equal((await post("2001:db8:1:2::1")).status, 200);
  assert.equal((await post("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).status, 429);
  assert.equal((await post("2001:db8:1:2:1:2:3:4")).status, 429);
  assert.equal((await post("2001:db8:1:3::1")).status, 200);
  assert.equal((await post("203.0.113.9")).status, 200);
  assert.equal((await post("::ffff:203.0.113.9")).status, 429);
});

test("caps the rate-limit table and only rejects new addresses when full", async () => {
  const gw = await startGateway({
    env: { PER_IP_PER_MINUTE: "10", RATE_LIMIT_MAX_ENTRIES: "3", CLIENT_IP_HEADER: "x-client-ip" },
  });
  const post = (ip: string) => request(gw.port, { headers: { ...MCP_HEADERS, "x-client-ip": ip }, body: RPC });
  for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.3"]) assert.equal((await post(ip)).status, 200);
  assert.equal((await post("198.51.100.4")).status, 429);
  assert.equal((await post("198.51.100.1")).status, 200);
  assert.equal((await post("198.51.100.4")).status, 429);
});

test("never passes MCP_TOKEN or the Authorization header to the MCP server", async () => {
  const token = "t".repeat(24);
  const gw = await startGateway({ env: { MCP_ACCESS: "token", MCP_TOKEN: token } });
  const reply = await request(gw.port, {
    headers: { ...MCP_HEADERS, authorization: "Bearer " + token, "mcp-protocol-version": "2025-06-18" },
    body: RPC,
  });
  assert.equal(reply.status, 200);
  const seen = JSON.parse(reply.body);
  assert.equal(seen.mcpToken, null);
  assert.equal(seen.authorization, null);
  assert.equal(seen.headers.includes("authorization"), false);
  assert.equal(seen.headers.includes("mcp-token"), false);
  assert.equal(seen.body, RPC);
});

test("returns 500 on an unexpected handler error and keeps running", async () => {
  const gw = await startGateway({ fault: true });
  const fault = await request(gw.port, { headers: { ...MCP_HEADERS, "mcp-protocol-version": "inject-fault" }, body: RPC });
  assert.equal(fault.status, 500);
  assert.match(fault.body, /Internal server error/);
  assert.match(gw.stderr(), /request failed: injected fault/);
  assert.equal(gw.child.exitCode, null);
  assert.equal((await request(gw.port, { headers: MCP_HEADERS, body: RPC })).status, 200);
});

test("a client disconnecting mid-upload just closes the connection", async () => {
  const gw = await startGateway();
  await new Promise<void>((resolve) => {
    const socket = net.connect(gw.port, "127.0.0.1", () => {
      socket.write(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 500000\r\n\r\n{\"partial\":",
      );
      setTimeout(() => {
        socket.destroy();
        resolve();
      }, 50);
    });
    socket.on("error", () => resolve());
  });
  await new Promise((r) => setTimeout(r, 150));
  assert.doesNotMatch(gw.stderr(), /request failed/);
  assert.equal((await request(gw.port, { headers: MCP_HEADERS, body: RPC })).status, 200);
});
