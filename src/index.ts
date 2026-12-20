#!/usr/bin/env node
import { makeAtlas } from "./atlas.js";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CatalogStore } from "./catalog-store.js";
import { loadConfig } from "./config.js";
import { VectorCache } from "./search-index.js";
import { createServer } from "./server.js";

const MCP_PATH = "/mcp";
const MAX_BODY_BYTES = 1_000_000;

/**
 * One global budget per minute. Embedding a query costs CPU, and client IPs
 * behind a proxy can't be trusted, so this caps total load rather than per
 * caller.
 */
function minuteBudget(limit: number) {
  let minute = 0;
  let used = 0;
  return () => {
    const now = Math.floor(Date.now() / 60_000);
    if (now !== minute) {
      minute = now;
      used = 0;
    }
    return ++used <= limit;
  };
}

// Logs go to stderr: in stdio mode stdout carries the MCP protocol.
const log = (...args: unknown[]) => console.error("[dolores-mcp]", ...args);

let config;
try {
  config = { ...loadConfig(), atlas: undefined as ReturnType<typeof makeAtlas> | undefined, usage: process.env.DOLORES_MCP_USAGE_PATH
    ? JSON.parse(readFileSync(process.env.DOLORES_MCP_USAGE_PATH, "utf8")) : undefined };
} catch (err) {
  log(err instanceof Error ? err.message : "invalid configuration");
  process.exit(1);
}

const store = new CatalogStore(config.source, config.embedder, new VectorCache(config.cachePath), {
  demoAssessments: config.demoAssessments,
});
try {
  const { snapshot, index, demoAssessments } = await store.refresh();
  log(`catalogue loaded from ${snapshot.source}: ${index.size} entries, search model ${config.embedder.id}`);
  if (demoAssessments > 0) log(`DEMO assessments on: ${demoAssessments} entries carry demo trust scores`);
} catch {
  log("first catalogue load failed; tools will retry on use");
}
if(process.env.DOLORES_CHAT === "on"){
  if(config.host!=="127.0.0.1"||config.sourceKind!=="file") throw Error("Chat requires the local file profile");
  config.atlas=makeAtlas(await store.get(),config.usage??{});
  log("Atlas",config.atlas.summary);
}
store.startAutoRefresh(config.refreshSeconds);

if (process.argv.includes("--stdio")) {
  await createServer(store, config).connect(new StdioServerTransport());
} else {
  const allow = minuteBudget(config.maxRequestsPerMinute);
  const http = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if(config.atlas && (req.headers.origin || req.headers.host !== "127.0.0.1:"+config.port)){
      res.writeHead(403).end(); return;
    }
    if (url.pathname === "/health") {
      const ok = store.lastError === null;
      res.writeHead(ok ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify({ ok }));
      return;
    }
    if (url.pathname !== MCP_PATH) {
      res.writeHead(404).end("not found");
      return;
    }
    if (!allow()) {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "60" }).end(
        JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Rate limited, retry in a minute" }, id: null }),
      );
      return;
    }
    // Stateless: a fresh server and transport per request.
    const server = createServer(store, config);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      let body: unknown;
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += (chunk as Buffer).length;
          if (size > MAX_BODY_BYTES) {
            res.writeHead(413).end();
            return;
          }
          chunks.push(chunk as Buffer);
        }
        const raw = Buffer.concat(chunks).toString("utf8");
        body = raw ? JSON.parse(raw) : undefined;
      }
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      log("request failed:", err instanceof Error ? err.message : err);
      if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null }));
    }
  });
  http.listen(config.port, config.host, () => log(`listening on http://${config.host}:${config.port}${MCP_PATH}`));
}

const shutdown = async () => {
  await store.close().catch(() => {});
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
