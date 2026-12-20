/**
 * Build-time warm-up, used by the Dockerfile: downloads the local embedding
 * model into DOLORES_MCP_CACHE_DIR and, when DOLORES_MCP_BUNDLE_PATH is set,
 * embeds that catalogue too, so the server starts without network access or
 * a cold embedding pass.
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { DEFAULT_LOCAL_MODEL, LocalEmbedder } from "./embeddings.js";
import { SearchIndex, VectorCache } from "./search-index.js";
import { FileSource } from "./sources.js";

const cacheDir = process.env.DOLORES_MCP_CACHE_DIR ?? join(homedir(), ".cache", "dolores-mcp");
const model = process.env.DOLORES_MCP_EMBEDDING_MODEL || DEFAULT_LOCAL_MODEL;
const embedder = new LocalEmbedder(model, join(cacheDir, "models"));
const [v] = await embedder.embed(["warm up"]);
console.error(`[dolores-mcp] model ${model} ready (${v.length} dimensions)`);

const bundlePath = process.env.DOLORES_MCP_BUNDLE_PATH;
if (bundlePath) {
  const { bundle } = await new FileSource(bundlePath).load();
  const index = await SearchIndex.build(bundle, embedder, new VectorCache(join(cacheDir, "vectors.json")));
  console.error(`[dolores-mcp] embedded ${index.size} catalogue entries into the vector cache`);
}
