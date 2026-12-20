/**
 * Semantic search over published catalogue entries.
 *
 * Each entry becomes one short document (names, descriptions, category, tags,
 * capability/protocol/network labels; never URLs). Documents are embedded once and cached by
 * (model, text hash), so a refresh only embeds entries whose text changed.
 *
 * Ranking blends embedding similarity with a small exact-word boost, so
 * a query naming a provider ("Exa") still finds it even when the model is
 * vague about proper nouns.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { cosine, type Embedder } from "./embeddings.js";
import type { Bundle, Discovery, Entry } from "./model.js";

const LEXICAL_WEIGHT = 0.15;

const STOP_WORDS = new Set(
  ("a an and the for to of in on with me my i need want find best good can you who which that is are be some any " +
    "please get give from provider service services endpoint endpoints possible api apis do does how what").split(" "),
);

function fold(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

export function queryTokens(query: string): string[] {
  return [...new Set(fold(query).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1 && !STOP_WORDS.has(w)))];
}

function labels(ids: string[], choices: { id: string; label: string }[]): string[] {
  return choices.filter((c) => ids.includes(c.id)).map((c) => c.label);
}

/** The text embedded for one entry. Order puts the most specific text first. */
export function documentText(entry: Entry, discovery: Discovery): string {
  const src = entry.source_metadata;
  const category = discovery.categories.find((c) => c.id === entry.category_id)?.label ?? src?.category;
  const parts = [
    `${entry.service.name} by ${entry.provider.name}`,
    src?.endpoint_description ?? null,
    entry.description ?? null,
    src?.service_description ?? null,
    category ? `Category: ${category}` : null,
    src?.tags.length ? `Tags: ${src.tags.join(", ")}` : null,
    labels(entry.capability_ids, discovery.capabilities).join(", ") || null,
    labels(entry.protocol_ids, discovery.protocols).join(", ") || null,
    labels(entry.network_ids, discovery.networks).join(", ") || null,
  ];
  // Drop repeats (the entry description often equals the endpoint description).
  return [...new Set(parts.filter((p): p is string => !!p && p.trim() !== ""))].join(". ");
}

function lexicalText(entry: Entry): string {
  const src = entry.source_metadata;
  return fold(
    [entry.service.name, entry.provider.name, entry.description, src?.endpoint_description, src?.service_description, ...(src?.tags ?? [])]
      .filter(Boolean)
      .join(" "),
  );
}

function hashText(embedderId: string, text: string): string {
  return createHash("sha256").update(embedderId).update("\0").update(text).digest("hex");
}

/** On-disk vector cache. Corrupt or missing files are treated as empty. */
export class VectorCache {
  private vectors = new Map<string, Float32Array>();
  private dirty = false;

  constructor(private path: string | null) {
    if (!path) return;
    try {
      const stored = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
      for (const [key, b64] of Object.entries(stored)) {
        const buf = Buffer.from(b64, "base64");
        this.vectors.set(key, new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4));
      }
    } catch {
      // first run, or an unreadable cache: rebuild it
    }
  }

  get(key: string) {
    return this.vectors.get(key);
  }

  set(key: string, v: Float32Array) {
    this.vectors.set(key, v);
    this.dirty = true;
  }

  /** Keeps only the given keys, so the cache doesn't grow forever. */
  retain(keys: Set<string>) {
    for (const k of this.vectors.keys()) {
      if (!keys.has(k)) {
        this.vectors.delete(k);
        this.dirty = true;
      }
    }
  }

  save() {
    if (!this.path || !this.dirty) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const out: Record<string, string> = {};
    for (const [k, v] of this.vectors) out[k] = Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64");
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    renameSync(tmp, this.path);
    this.dirty = false;
  }
}

export interface SearchHit {
  entry: Entry;
  /** Blended relevance, 0..1. */
  relevance: number;
  similarity: number;
  matched_words: string[];
}

export class SearchIndex {
  private constructor(
    private embedder: Embedder,
    private rows: { entry: Entry; vector: Float32Array; lexical: string }[],
  ) {}

  static async build(bundle: Bundle, embedder: Embedder, cache: VectorCache): Promise<SearchIndex> {
    const docs = bundle.entries.map((entry) => {
      const text = documentText(entry, bundle.metadata);
      return { entry, text, key: hashText(embedder.id, text) };
    });
    const missing = docs.filter((d) => !cache.get(d.key));
    if (missing.length > 0) {
      const vectors = await embedder.embed(missing.map((d) => d.text));
      missing.forEach((d, i) => cache.set(d.key, vectors[i]));
    }
    cache.retain(new Set(docs.map((d) => d.key)));
    cache.save();
    return new SearchIndex(
      embedder,
      docs.map((d) => ({ entry: d.entry, vector: cache.get(d.key)!, lexical: lexicalText(d.entry) })),
    );
  }

  get size() {
    return this.rows.length;
  }

  async search(query: string, options: { limit: number; minRelevance: number; filter?: (e: Entry) => boolean }): Promise<SearchHit[]> {
    if (this.rows.length === 0) return [];
    const [q] = await this.embedder.embed([query]);
    const tokens = queryTokens(query);
    const hits: SearchHit[] = [];
    for (const row of this.rows) {
      if (options.filter && !options.filter(row.entry)) continue;
      const similarity = cosine(q, row.vector);
      const matched = tokens.filter((t) => row.lexical.includes(t));
      const lexical = tokens.length ? matched.length / tokens.length : 0;
      const relevance = (1 - LEXICAL_WEIGHT) * similarity + LEXICAL_WEIGHT * lexical;
      if (relevance >= options.minRelevance) {
        hits.push({ entry: row.entry, relevance, similarity, matched_words: matched });
      }
    }
    hits.sort((a, b) => b.relevance - a.relevance || a.entry.entry_id.localeCompare(b.entry.entry_id));
    return hits.slice(0, options.limit);
  }
}
