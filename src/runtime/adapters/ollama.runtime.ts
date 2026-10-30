import { env } from '../../config/env';
import { AgentProvider } from '../../models';
import { BaseRuntime } from '../base.runtime';
import { CompletionRequest, CompletionResult } from '../runtime.types';

interface OllamaResponse {
  message?: { content?: string };
  model?: string;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

/**
 * OllamaRuntime — local models, no API key.
 * Notable vendor traits: `stream` must be explicitly false for a single
 * JSON body, options live under `options`, and token counts are named
 * prompt_eval_count / eval_count.
 *
 * This adapter is also the future home of the local memory layer's
 * embedding calls (/api/embeddings) in the vector DB sprint.
 */
export class OllamaRuntime extends BaseRuntime {
  readonly provider = AgentProvider.OLLAMA;

  isConfigured(): boolean {
    return Boolean(env.providers.ollama.baseUrl);
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    this.assertConfigured();
    const startedAt = Date.now();

    const options: Record<string, unknown> = { num_predict: request.maxTokens };
    if (request.temperature !== undefined) options.temperature = request.temperature;

    const payload = {
      model: request.modelName,
      stream: false,
      options,
      messages: [
        { role: 'system', content: request.systemPrompt },
        ...request.messages.map((m) => ({ role: m.role, content: m.content })),
      ],
    };

    const data = await this.postJson<OllamaResponse>(
      `${env.providers.ollama.baseUrl}/api/chat`,
      payload,
      {},
    );

    return {
      content: (data.message?.content ?? '').trim(),
      provider: this.provider,
      modelName: data.model ?? request.modelName,
      usage: {
        inputTokens: data.prompt_eval_count ?? null,
        outputTokens: data.eval_count ?? null,
      },
      finishReason: data.done_reason ?? null,
      latencyMs: Date.now() - startedAt,
    };
  }
}
