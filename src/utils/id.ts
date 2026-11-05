import { randomUUID } from 'crypto';

/**
 * Entity id generation.
 *
 * node:crypto's randomUUID is a compliant v4 UUID generator built into
 * Node, which makes the `uuid` package a dependency that buys nothing.
 * Same reasoning as the provider SDKs, the LiveKit SDK and the vector
 * database: a dependency has to earn its place.
 *
 * Centralized here so switching id schemes later — ULIDs for sortable
 * keys, say — is one file rather than a grep across the services.
 */
export function newId(): string {
  return randomUUID();
}
