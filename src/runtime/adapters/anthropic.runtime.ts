import { env } from '../../config/env';
import { AgentProvider } from '../../models';
import { BaseRuntime } from '../base.runtime';
import { CompletionRequest, CompletionResult } from '../runtime.types';

/** Shape of the /v1/messages response we actually consume. */
interface AnthropicResponse {
  content: Array<{ type: string; text?: string }>;
  model: string;
  stop_reason: string | null;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/**
 * AnthropicRuntime
 * Notable vendor traits: `system` is a top-level field (not a message),
 * `max_tokens` is required, and content comes back as a block array.
 */
export class AnthropicRuntime extends BaseRuntime {
  readonly provider = AgentProvider.ANTHROPIC;

  isConfigured(): boolean {
    return Boolean(env.providers.anthropic.apiKey);
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    this.assertConfigured();
    const startedAt = Date.now();

    const payload: Record<string, unknown> = {
      model: request.modelName,
      max_tokens: request.maxTokens,
      system: request.systemPrompt,
      messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
    };
    if (request.temperature !== undefined) payload.temperature = request.temperature;

    const data = await this.postJson<AnthropicResponse>(
      `${env.providers.anthropic.baseUrl}/v1/messages`,
      payload,
      {
        'x-api-key': env.providers.anthropic.apiKey,
        'anthropic-version': env.providers.anthropic.apiVersion,
      },
    );

    const text = data.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text ?? '')
      .join('\n')
      .trim();

    return {
      content: text,
      provider: this.provider,
      modelName: data.model ?? request.modelName,
      usage: {
        inputTokens: data.usage?.input_tokens ?? null,
        outputTokens: data.usage?.output_tokens ?? null,
      },
      finishReason: data.stop_reason ?? null,
      latencyMs: Date.now() - startedAt,
    };
  }
}
