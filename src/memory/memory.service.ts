import { newId } from '../utils/id';
import { env } from '../config/env';
import { AgentProvider, EntityId, RoomMessage } from '../models';
import { runtimeRegistry } from '../runtime/runtime.registry';
import { embeddingProvider } from './ollama.embeddings';
import { vectorStore } from './memory.store';
import { persistMemory } from '../repositories';
import { MemoryHit, MemoryKind, MemoryRecord } from './vector.types';

/**
 * MemoryService — the room's long-term recall.
 *
 * Two layers, deliberately separate:
 *   - Short-term memory is the transcript, already fed to every agent.
 *   - Long-term memory is *summarized*. Indexing raw messages would fill
 *     the vector space with "ok", "anladım" and other replies that carry
 *     no retrievable content, and every retrieval would surface them.
 *     A compressed note per exchange is what is worth keeping.
 *
 * Nothing here is allowed to break a room. Summarization runs after the
 * reply has already been returned, embedding failures degrade to
 * keyword search, and every public method swallows its own errors.
 */
export class MemoryService {
  get enabled(): boolean {
    return env.memory.enabled;
  }

  /**
   * Compresses an exchange into a durable note and indexes it.
   *
   * Fire-and-forget by design: the caller does not await this, because
   * making the operator wait on a summarization round-trip after the
   * agents have already answered is latency with nothing to show for it.
   */
  rememberInBackground(projectId: EntityId, messages: RoomMessage[]): void {
    if (!this.enabled) return;
    void this.remember(projectId, messages).catch((err) =>
      console.warn(`[Memory] remember failed: ${message(err)}`),
    );
  }

  async remember(projectId: EntityId, messages: RoomMessage[]): Promise<MemoryRecord | null> {
    if (!this.enabled || messages.length === 0) return null;

    const transcript = messages
      .map((m) => `${m.senderType}:${m.senderId}: ${m.content}`)
      .join('\n');

    const summary = await this.summarize(transcript);
    if (!summary) return null;

    return this.store(projectId, summary, 'summary', {
      messageIds: messages.map((m) => m.id),
      messageCount: messages.length,
    });
  }

  /** Stores an arbitrary piece of knowledge — used by remember() and the memory tool. */
  async store(
    projectId: EntityId,
    text: string,
    kind: MemoryKind,
    metadata: Record<string, unknown> = {},
  ): Promise<MemoryRecord> {
    const vectors = await embeddingProvider.embed([text]);

    const record: MemoryRecord = {
      id: newId(),
      projectId,
      kind,
      text,
      // A record with no embedding is still kept: keyword search can
      // reach it, and it can be re-embedded later.
      embedding: vectors?.[0] ?? null,
      metadata,
      createdAt: new Date().toISOString(),
    };

    const saved = await vectorStore.upsert(record);
    persistMemory();
    return saved;
  }

  /**
   * Finds knowledge relevant to a query. Falls back to keyword matching
   * when embeddings are unavailable, and returns an empty list rather
   * than throwing on any failure.
   */
  async recall(projectId: EntityId, query: string, limit = env.memory.recallLimit): Promise<MemoryHit[]> {
    if (!this.enabled || !query.trim()) return [];

    try {
      const vectors = await embeddingProvider.embed([query]);
      const vector = vectors?.[0];

      // A degenerate vector (all zeros) makes every cosine score 0, which
      // would silently look like "nothing relevant exists" rather than
      // "the embedding was useless". Treat it as no embedding at all.
      if (vector && hasMagnitude(vector)) {
        // A weak nearest neighbour is worse than nothing: it injects an
        // unrelated note as if it were context the agent should rely on.
        const semantic = (await vectorStore.search(projectId, vector, limit)).filter(
          (hit) => hit.score >= env.memory.minScore,
        );
        if (semantic.length > 0) return semantic;
      }

      // Reached when embeddings are unavailable, degenerate, or simply
      // missed. Term overlap is a weaker signal than semantic distance
      // but a real one, and it is the difference between recalling a
      // decision and re-litigating it.
      return (await vectorStore.keywordSearch(projectId, query, limit)).filter(
        (hit) => hit.score >= env.memory.minScore,
      );
    } catch (err) {
      console.warn(`[Memory] recall failed: ${message(err)}`);
      return [];
    }
  }

  /** Renders recalled notes as a block for an agent's system prompt. */
  async recallBlock(projectId: EntityId, query: string): Promise<string> {
    const hits = await this.recall(projectId, query);
    if (hits.length === 0) return '';

    const lines = hits.map(
      (hit) => `- (${hit.record.kind}, ${hit.record.createdAt.slice(0, 10)}) ${hit.record.text}`,
    );
    return [
      '--- RELEVANT MEMORY FROM EARLIER SESSIONS ---',
      ...lines,
      'Treat these as background that may be out of date; the current conversation wins.',
    ].join('\n');
  }

  /**
   * Summarization uses complete() rather than stream(): nobody is
   * watching this output token by token, and a single call is simpler
   * than consuming a stream to discard the deltas.
   */
  private async summarize(transcript: string): Promise<string | null> {
    const provider = env.memory.summarizerProvider as AgentProvider;

    try {
      const runtime = runtimeRegistry.get(provider);
      if (!runtime.isConfigured()) return null;

      const result = await runtime.complete({
        systemPrompt:
          'You compress team conversations into durable notes for long-term recall. ' +
          'Write 2-4 sentences capturing decisions made, constraints agreed, and open ' +
          'questions. Omit pleasantries and restatements. If the exchange decided ' +
          'nothing, reply with exactly: NOTHING.',
        messages: [{ role: 'user', content: transcript }],
        modelName: env.memory.summarizerModel,
        maxTokens: 300,
      });

      const text = result.content.trim();
      // The model is told to say NOTHING rather than inventing a summary
      // of an exchange that settled nothing — otherwise memory fills with
      // paraphrases of small talk.
      return !text || text.toUpperCase().startsWith('NOTHING') ? null : text;
    } catch (err) {
      console.warn(`[Memory] summarization unavailable: ${message(err)}`);
      return null;
    }
  }
}

export const memoryService = new MemoryService();

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** False for an all-zero vector, which carries no direction to compare against. */
function hasMagnitude(vector: number[]): boolean {
  return vector.some((value) => value !== 0);
}
