/**
 * common.types.ts
 * ------------------------------------------------------------------
 * Shared primitives used across all domain models.
 * IDs are plain strings (UUID v4) so the persistence layer can be
 * swapped (In-Memory -> PostgreSQL / MongoDB) without touching the
 * domain layer.
 */

/** Branded-friendly alias — keeps signatures self-documenting. */
export type EntityId = string;

/** ISO-8601 timestamp string. Serializes cleanly to JSON for mobile clients. */
export type ISODateString = string;

/** Every persisted entity shares these fields. */
export interface BaseEntity {
  id: EntityId;
  createdAt: ISODateString;
  updatedAt: ISODateString;
}

/** LLM providers supported by the orchestrator. */
export enum AgentProvider {
  ANTHROPIC = 'anthropic',
  OPENAI = 'openai',
  GOOGLE = 'google',
  OLLAMA = 'ollama',
}

/** Standard envelope every REST endpoint returns (mobile-ready). */
export interface ApiResponse<T> {
  success: boolean;
  data: T | null;
  error: string | null;
  meta?: {
    timestamp: ISODateString;
    [key: string]: unknown;
  };
}
