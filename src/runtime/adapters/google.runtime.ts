import { env } from '../../config/env';
import { AgentProvider } from '../../models';
import { BaseRuntime } from '../base.runtime';
import { CompletionRequest, CompletionResult } from '../runtime.types';

interface GoogleResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
    finishReason?: string;
  }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
}

/**
 * GoogleRuntime
 * Notable vendor traits: the assistant role is called 'model', turns are
 * `contents` with a `parts` array, the system prompt goes in
 * `systemInstruction`, and generation settings nest under
 * `generationConfig`.
 */
export class GoogleRuntime extends BaseRuntime {
  readonly provider = AgentProvider.GOOGLE;

  isConfigured(): boolean {
    return Boolean(env.providers.google.apiKey);
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    this.assertConfigured();
    const startedAt = Date.now();

    const generationConfig: Record<string, unknown> = {
      maxOutputTokens: request.maxTokens,
    };
    if (request.temperature !== undefined) {
      generationConfig.temperature = request.temperature;
    }

    const payload = {
      systemInstruction: { parts: [{ text: request.systemPrompt }] },
      contents: request.messages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      })),
      generationConfig,
    };

    const url =
      `${env.providers.google.baseUrl}/v1beta/models/` +
      `${encodeURIComponent(request.modelName)}:generateContent`;

    // Key travels in a header rather than a query string — keeps it out of logs.
    const data = await this.postJson<GoogleResponse>(url, payload, {
      'x-goog-api-key': env.providers.google.apiKey,
    });

    const candidate = data.candidates?.[0];
    const text = (candidate?.content?.parts ?? [])
      .map((part) => part.text ?? '')
      .join('\n')
      .trim();

    return {
      content: text,
      provider: this.provider,
      modelName: request.modelName,
      usage: {
        inputTokens: data.usageMetadata?.promptTokenCount ?? null,
        outputTokens: data.usageMetadata?.candidatesTokenCount ?? null,
      },
      finishReason: candidate?.finishReason ?? null,
      latencyMs: Date.now() - startedAt,
    };
  }
}
