/**
 * Holds the current catalogue and its search index, and refreshes both.
 * Queries always use the last good snapshot; a failed refresh is reported in
 * catalog_info but never empties the catalogue.
 */
import { applyDemoAssessments } from "./demo.js";
import type { Embedder } from "./embeddings.js";
import { SearchIndex, VectorCache } from "./search-index.js";
import type { CatalogSnapshot, CatalogSource } from "./sources.js";

export interface Loaded {
  snapshot: CatalogSnapshot;
  index: SearchIndex;
  /** How many entries carry a DEMO assessment (0 unless demo mode is on). */
  demoAssessments: number;
}

export class CatalogStore {
  private current: Loaded | null = null;
  private inflight: Promise<Loaded> | null = null;
  private timer: NodeJS.Timeout | null = null;
  lastError: string | null = null;

  constructor(
    private source: CatalogSource,
    private embedder: Embedder,
    private cache: VectorCache,
    private options: { demoAssessments?: boolean } = {},
  ) {}

  get embedderId() {
    return this.embedder.id;
  }

  /** Loads now. Concurrent callers share one load. */
  refresh(): Promise<Loaded> {
    this.inflight ??= (async () => {
      try {
        const snapshot = await this.source.load();
        const demoAssessments = this.options.demoAssessments ? applyDemoAssessments(snapshot.bundle, Date.now()) : 0;
        const index = await SearchIndex.build(snapshot.bundle, this.embedder, this.cache);
        this.current = { snapshot, index, demoAssessments };
        this.lastError = null;
        return this.current;
      } catch (err) {
        // Keep the message generic: connection strings and SQL never leave the process.
        this.lastError = `catalogue refresh failed: ${err instanceof Error ? err.name : "error"}`;
        console.error("[dolores-mcp]", this.lastError, err instanceof Error ? err.message : "");
        throw err;
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  /** The current catalogue, loading it on first use. */
  async get(): Promise<Loaded> {
    return this.current ?? this.refresh();
  }

  startAutoRefresh(seconds: number) {
    if (seconds <= 0) return;
    this.timer = setInterval(() => void this.refresh().catch(() => {}), seconds * 1000);
    this.timer.unref();
  }

  async close() {
    if (this.timer) clearInterval(this.timer);
    await this.source.close();
  }
}
