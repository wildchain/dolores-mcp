/**
 * Where the published catalogue comes from: a PublicationBundle JSON file
 * (FileSource).
 */
import { readFileSync } from "node:fs";
import { applyEffectiveState } from "./effective.js";
import { parseBundle, type Bundle } from "./model.js";

export interface CatalogSnapshot {
  bundle: Bundle;
  /** null when nothing has been published yet. */
  generation_id: string | null;
  read_at: string;
  source: "file";
}

export interface CatalogSource {
  load(): Promise<CatalogSnapshot>;
  close(): Promise<void>;
}

export class FileSource implements CatalogSource {
  constructor(private path: string) {}

  async load(): Promise<CatalogSnapshot> {
    const raw = JSON.parse(readFileSync(this.path, "utf8")) as { x_dolores_snapshot?: { generation_id?: string } };
    const bundle = parseBundle(raw);
    const now = Date.now();
    applyEffectiveState(bundle, now);
    // A snapshot file may record the generation it came from.
    const generation = typeof raw.x_dolores_snapshot?.generation_id === "string" ? raw.x_dolores_snapshot.generation_id : null;
    return { bundle, generation_id: generation, read_at: new Date(now).toISOString(), source: "file" };
  }

  async close(): Promise<void> {}
}
