import { EntityId, ISODateString } from '../models';

/**
 * vector.types.ts
 * ------------------------------------------------------------------
 * The long-term memory contract.
 *
 * Same discipline as the repository layer: the service depends on these
 * interfaces, never on a concrete store. The in-process implementation
 * is right for a room producing a few thousand vectors; when that stops
 * being true, a Qdrant or pgvector class slots in here and nothing else
 * changes.
 */

/** What kind of knowledge a record holds — lets retrieval filter by purpose. */
export type MemoryKind = 'summary' | 'decision' | 'note';

export interface MemoryRecord {
  id: EntityId;
  projectId: EntityId;
  kind: MemoryKind;
  text: string;
  /** Null when embedding was unavailable; such records are still searchable by keyword. */
  embedding: number[] | null;
  /**
   * The model that produced the embedding.
   *
   * Recorded because search can only compare vectors of equal length, so
   * changing EMBEDDING_MODEL silently excluded every older record from
   * vector search with no signal at all.
   */
  embeddingModel?: string | null;
  /** Free-form provenance: which agents spoke, which messages it covers. */
  metadata: Record<string, unknown>;
  createdAt: ISODateString;
}

export interface MemoryHit {
  record: MemoryRecord;
  /** Cosine similarity in [-1, 1], or a keyword-match score when no embedding exists. */
  score: number;
}

export interface IVectorStore {
  upsert(record: MemoryRecord): Promise<MemoryRecord>;
  /** Nearest neighbours within one project. Rooms never see each other's memory. */
  search(projectId: EntityId, embedding: number[], limit: number): Promise<MemoryHit[]>;
  /** Fallback path used when embeddings are unavailable. */
  keywordSearch(projectId: EntityId, query: string, limit: number): Promise<MemoryHit[]>;
  listByProject(projectId: EntityId): Promise<MemoryRecord[]>;
  deleteByProject(projectId: EntityId): Promise<void>;
  size(): Promise<number>;
}

/** Turns text into vectors. Separate from the store so either can be swapped alone. */
export interface IEmbeddingProvider {
  readonly model: string;
  isConfigured(): boolean;
  /** Returns null rather than throwing — memory is an enrichment, not a dependency. */
  embed(texts: string[]): Promise<number[][] | null>;
}
