import { env } from '../config/env';
import { IEmbeddingProvider } from './vector.types';

interface OllamaEmbedResponse {
  embeddings?: number[][];
}

/**
 * OllamaEmbeddingProvider — local embeddings, no API key, no data
 * leaving the machine. That last point is the reason local memory was
 * specified with Ollama in the first place: a room's entire history
 * would otherwise be shipped to a third party to be indexed.
 *
 * Every failure path returns null instead of throwing. A room must keep
 * working when Ollama is not running, just without long-term recall.
 */
export class OllamaEmbeddingProvider implements IEmbeddingProvider {
  readonly model = env.memory.embeddingModel;

  isConfigured(): boolean {
    return Boolean(env.providers.ollama.baseUrl) && env.memory.enabled;
  }

  async embed(texts: string[]): Promise<number[][] | null> {
    if (!this.isConfigured() || texts.length === 0) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), env.memory.timeoutMs);

    try {
      const response = await fetch(`${env.providers.ollama.baseUrl}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.model, input: texts }),
        signal: controller.signal,
      });

      if (!response.ok) {
        console.warn(`[Memory] Embedding request failed with ${response.status}`);
        return null;
      }

      const data = (await response.json()) as OllamaEmbedResponse;

      // /api/embed returns `embeddings`. The single-vector `embedding`
      // field belongs to the older /api/embeddings endpoint, which takes
      // a different request shape (`prompt`, not `input`) — so reading
      // it here was dead code claiming a compatibility this adapter does
      // not provide. An Ollama too old for /api/embed returns 404 and is
      // handled above.
      const vectors = data.embeddings ?? null;
      if (!vectors || vectors.length !== texts.length) {
        console.warn('[Memory] Embedding response shape unexpected — skipping');
        return null;
      }
      return vectors;
    } catch (err) {
      console.warn(
        `[Memory] Embeddings unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

export const embeddingProvider = new OllamaEmbeddingProvider();
