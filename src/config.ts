import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LOCAL_MODEL, LocalEmbedder, OpenAICompatibleEmbedder, type Embedder } from "./embeddings.js";
import { FileSource, type CatalogSource } from "./sources.js";

export interface Config {
  source: CatalogSource;
  sourceKind: "file";
  embedder: Embedder;
  cachePath: string | null;
  refreshSeconds: number;
  minRelevance: number;
  port: number;
  host: string;
  maxRequestsPerMinute: number;
  demoAssessments: boolean;
}

function number(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${key} must be a number`);
  return n;
}

/** Reads DOLORES_MCP_* variables. Errors name the variable, never its value. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const bundlePath = env.DOLORES_MCP_BUNDLE_PATH;
  if (!bundlePath) throw new Error("DOLORES_MCP_BUNDLE_PATH is required: set it to a catalogue bundle JSON file");
  const source: CatalogSource = new FileSource(bundlePath);

  const cacheDir = env.DOLORES_MCP_CACHE_DIR ?? join(homedir(), ".cache", "dolores-mcp");
  const provider = env.DOLORES_MCP_EMBEDDINGS ?? "local";
  let embedder: Embedder;
  if (provider === "local") {
    embedder = new LocalEmbedder(env.DOLORES_MCP_EMBEDDING_MODEL || DEFAULT_LOCAL_MODEL, join(cacheDir, "models"));
  } else if (provider === "openai") {
    embedder = new OpenAICompatibleEmbedder(
      env.DOLORES_MCP_EMBEDDING_BASE_URL || "https://api.openai.com/v1",
      env.DOLORES_MCP_EMBEDDING_MODEL || "text-embedding-3-small",
      env.DOLORES_MCP_EMBEDDING_API_KEY,
    );
  } else {
    throw new Error("DOLORES_MCP_EMBEDDINGS must be local or openai");
  }

  return {
    source,
    sourceKind: "file",
    embedder,
    cachePath: env.DOLORES_MCP_CACHE_DIR === "off" ? null : join(cacheDir, "vectors.json"),
    refreshSeconds: number(env, "DOLORES_MCP_REFRESH_SECONDS", 300),
    minRelevance: number(env, "DOLORES_MCP_MIN_RELEVANCE", 0.25),
    port: number(env, "PORT", 8787),
    host: env.HOST ?? "127.0.0.1",
    maxRequestsPerMinute: number(env, "DOLORES_MCP_MAX_REQUESTS_PER_MINUTE", 600),
    demoAssessments: env.DOLORES_MCP_DEMO_ASSESSMENTS === "on",
  };
}
