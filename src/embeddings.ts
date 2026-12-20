/**
 * Text embedding providers. The search index only needs `embed`.
 *
 * - local: runs a small sentence-embedding model in-process with
 *   transformers.js. No API key, no per-query cost. The model (~25 MB) is
 *   downloaded from Hugging Face on first use and cached on disk.
 * - openai: any OpenAI-compatible /v1/embeddings endpoint (OpenAI, Ollama,
 *   LM Studio, vLLM...). Set the base URL, model and key.
 */

export interface Embedder {
  /** Stable id of the model; part of the cache key, so changing it re-embeds. */
  readonly id: string;
  /** Returns one unit-length vector per input text. */
  embed(texts: string[]): Promise<Float32Array[]>;
}

export function normalize(v: Float32Array): Float32Array {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot; // both are unit length
}

export const DEFAULT_LOCAL_MODEL = "onnx-community/all-MiniLM-L6-v2-ONNX";

type FeatureExtractor = (
  texts: string[],
  options: { pooling: "mean"; normalize: boolean },
) => Promise<{ tolist(): number[][] }>;

export class LocalEmbedder implements Embedder {
  readonly id: string;
  private extractor: Promise<FeatureExtractor> | null = null;

  constructor(private model: string = DEFAULT_LOCAL_MODEL, private cacheDir?: string) {
    this.id = `local:${model}`;
  }

  private load(): Promise<FeatureExtractor> {
    this.extractor ??= (async () => {
      // An optional dependency: imported by name so the package isn't needed to build.
      const moduleName = "@huggingface/transformers";
      let lib: { env: { cacheDir: string | null }; pipeline: (task: string, model: string) => Promise<unknown> };
      try {
        lib = await import(moduleName);
      } catch {
        throw new Error(
          "Local embeddings need @huggingface/transformers. Run `npm install`, " +
            "or set DOLORES_MCP_EMBEDDINGS=openai.",
        );
      }
      if (this.cacheDir) lib.env.cacheDir = this.cacheDir;
      return (await lib.pipeline("feature-extraction", this.model)) as unknown as FeatureExtractor;
    })();
    return this.extractor;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    const extractor = await this.load();
    const out: Float32Array[] = [];
    // Small batches keep memory flat on big catalogues.
    for (let i = 0; i < texts.length; i += 32) {
      const result = await extractor(texts.slice(i, i + 32), { pooling: "mean", normalize: true });
      for (const row of result.tolist()) out.push(normalize(Float32Array.from(row)));
    }
    return out;
  }
}

export class OpenAICompatibleEmbedder implements Embedder {
  readonly id: string;

  constructor(
    private baseUrl: string,
    private model: string,
    private apiKey?: string,
  ) {
    this.id = `openai:${new URL(baseUrl).host}:${model}`;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += 96) {
      const res = await fetch(this.baseUrl.replace(/\/$/, "") + "/embeddings", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify({ model: this.model, input: texts.slice(i, i + 96) }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        // Status only: never echo the key or the response body.
        throw new Error(`embedding request failed with HTTP ${res.status}`);
      }
      const body = (await res.json()) as { data: { index: number; embedding: number[] }[] };
      const rows = [...body.data].sort((a, b) => a.index - b.index);
      for (const row of rows) out.push(normalize(Float32Array.from(row.embedding)));
    }
    return out;
  }
}
