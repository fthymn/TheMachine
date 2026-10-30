import { EntityId } from '../models';
import { IVectorStore, MemoryHit, MemoryRecord } from './vector.types';

/**
 * InMemoryVectorStore — exact nearest-neighbour search over a Map.
 *
 * No external vector database, on purpose. A room produces a few
 * thousand summaries over its lifetime; an exact cosine scan over that
 * is sub-millisecond, and it returns true nearest neighbours rather than
 * the approximate ones an ANN index trades accuracy for. Adding Qdrant
 * here would introduce a deployment dependency to solve a problem that
 * does not exist at this scale — and IVectorStore is the seam for the
 * day it does.
 *
 * Records are grouped by project so a scan touches one room's memory,
 * not the whole store, and so one room can never retrieve another's.
 */
export class InMemoryVectorStore implements IVectorStore {
  private readonly byProject = new Map<EntityId, MemoryRecord[]>();

  async upsert(record: MemoryRecord): Promise<MemoryRecord> {
    const bucket = this.byProject.get(record.projectId) ?? [];
    const index = bucket.findIndex((r) => r.id === record.id);
    if (index >= 0) bucket[index] = record;
    else bucket.push(record);
    this.byProject.set(record.projectId, bucket);
    return record;
  }

  async search(projectId: EntityId, embedding: number[], limit: number): Promise<MemoryHit[]> {
    const bucket = this.byProject.get(projectId) ?? [];
    return bucket
      .filter((record) => record.embedding?.length === embedding.length)
      .map((record) => ({ record, score: cosine(embedding, record.embedding!) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  /**
   * Used when embeddings are unavailable. Scores by how many query terms
   * a record contains, normalized — crude, but it keeps memory useful
   * with Ollama switched off instead of returning nothing.
   */
  async keywordSearch(projectId: EntityId, query: string, limit: number): Promise<MemoryHit[]> {
    const terms = query
      .toLowerCase()
      .split(/\W+/)
      .filter((t) => t.length > 2);
    if (terms.length === 0) return [];

    const bucket = this.byProject.get(projectId) ?? [];
    return bucket
      .map((record) => {
        const haystack = record.text.toLowerCase();
        const matched = terms.filter((t) => haystack.includes(t)).length;
        return { record, score: matched / terms.length };
      })
      .filter((hit) => hit.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  async listByProject(projectId: EntityId): Promise<MemoryRecord[]> {
    return [...(this.byProject.get(projectId) ?? [])];
  }

  async deleteByProject(projectId: EntityId): Promise<void> {
    this.byProject.delete(projectId);
  }

  async size(): Promise<number> {
    let total = 0;
    for (const bucket of this.byProject.values()) total += bucket.length;
    return total;
  }

  /** Snapshot hooks so memory survives a restart alongside the rest of the state. */
  export(): MemoryRecord[] {
    return [...this.byProject.values()].flat();
  }

  import(records: MemoryRecord[]): void {
    this.byProject.clear();
    for (const record of records) {
      const bucket = this.byProject.get(record.projectId) ?? [];
      bucket.push(record);
      this.byProject.set(record.projectId, bucket);
    }
  }
}

/**
 * Cosine similarity. Ollama's embeddings are not guaranteed normalized,
 * so the magnitudes are computed rather than assumed to be 1 — skipping
 * that is a silent accuracy bug, not an optimization.
 */
function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  const denominator = Math.sqrt(magA) * Math.sqrt(magB);
  return denominator === 0 ? 0 : dot / denominator;
}

export const vectorStore = new InMemoryVectorStore();
