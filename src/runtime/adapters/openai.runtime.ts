import { env } from '../../config/env';
import { AgentProvider } from '../../models';
import { BaseRuntime } from '../base.runtime';
import { CompletionRequest, CompletionResult } from '../runtime.types';

interface OpenAIResponse {
  choices: Array<{ message?: { content?: string }; finish_reason?: string | null }>;
  model: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/**
 * OpenAIRuntime
 * Notable vendor traits: the system prompt is just another message with
 * role 'system', and the reply lives under choices[0].message.content.
 */
export class OpenAIRuntime extends BaseRuntime {
  readonly provider = AgentProvider.OPENAI;

  isConfigured(): boolean {
    return Boolean(env.providers.openai.apiKey);
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    this.assertConfigured();
    const startedAt = Date.now();

    const payload: Record<string, unknown> = {
      model: request.modelName,
      max_completion_tokens: request.maxTokens,
      messages: [
        { role: 'system', content: request.systemPrompt },
        ...request.messages.map((m) => ({ role: m.role, content: m.content })),
      ],
    };
    if (request.temperature !== undefined) payload.temperature = request.temperature;

    const data = await this.postJson<OpenAIResponse>(
      `${env.providers.openai.baseUrl}/v1/chat/completions`,
      payload,
      { Authorization: `Bearer ${env.providers.openai.apiKey}` },
    );

    const choice = data.choices?.[0];

    return {
      content: (choice?.message?.content ?? '').trim(),
      provider: this.provider,
      modelName: data.model ?? request.modelName,
      usage: {
        inputTokens: data.usage?.prompt_tokens ?? null,
        outputTokens: data.usage?.completion_tokens ?? null,
      },
      finishReason: choice?.finish_reason ?? null,
      latencyMs: Date.now() - startedAt,
    };
  }
}
