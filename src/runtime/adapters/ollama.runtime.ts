import { env } from '../../config/env';
import { AgentProvider } from '../../models';
import { BaseRuntime } from '../base.runtime';
import {
  CompletionRequest,
  CompletionResult,
  RuntimeMessage,
  StreamEvent,
  ToolCall,
} from '../runtime.types';

interface OllamaToolCall {
  function?: { name?: string; arguments?: Record<string, unknown> | string };
}

interface OllamaResponse {
  message?: { content?: string; tool_calls?: OllamaToolCall[] };
  model?: string;
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

/**
 * OllamaRuntime — local models, no API key.
 * Vendor traits: `stream` must be explicitly false for a single JSON
 * body; streaming is newline-delimited JSON rather than SSE; options
 * live under `options`; tool calls carry no id (synthesized) and their
 * arguments are already an object.
 *
 * Embeddings for long-term memory come from the same Ollama host but a
 * different module — see memory/ollama.embeddings.ts, which calls
 * /api/embed.
 */
export class OllamaRuntime extends BaseRuntime {
  readonly provider = AgentProvider.OLLAMA;
  /**
   * Ollama's /api/chat takes no tool_choice.
   *
   * It also accepts a history containing tool messages with no `tools`
   * declared — unlike Anthropic and Google — so the orchestrator can
   * fall back to dropping tools for the forced-answer round.
   */
  readonly supportsToolChoice = false;

  isConfigured(): boolean {
    return Boolean(env.providers.ollama.baseUrl);
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    this.assertConfigured();
    const startedAt = Date.now();

    const data = await this.postJson<OllamaResponse>(
      `${env.providers.ollama.baseUrl}/api/chat`,
      this.payload(request, false),
      {},
    );

    return {
      content: (data.message?.content ?? '').trim(),
      toolCalls: this.extractCalls(data.message?.tool_calls),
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

  async *stream(request: CompletionRequest): AsyncIterable<StreamEvent> {
    this.assertConfigured();
    const startedAt = Date.now();

    let text = '';
    let finishReason: string | null = null;
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    const toolCalls: ToolCall[] = [];
    /** Set by the final `done: true` object; a cut stream never sends one. */
    let completed = false;
    let resolvedModel = request.modelName;

    // Ollama streams bare JSON objects, one per line — no `data:` prefix.
    for await (const line of this.postLines(
      `${env.providers.ollama.baseUrl}/api/chat`,
      this.payload(request, true),
      {},
    )) {
      const chunk = safeParse(line) as OllamaResponse | null;
      if (!chunk) continue;

      if (typeof chunk.model === 'string') resolvedModel = chunk.model;
      const piece = chunk.message?.content;
      if (typeof piece === 'string' && piece) {
        text += piece;
        yield { type: 'delta', text: piece };
      }

      if (chunk.message?.tool_calls?.length) {
        // Accumulated, not replaced: tool calls split across chunks
        // would otherwise lose everything but the last batch.
        toolCalls.push(...this.extractCalls(chunk.message.tool_calls, toolCalls.length));
      }

      if (chunk.done) {
        completed = true;
        finishReason = chunk.done_reason ?? finishReason;
        inputTokens = chunk.prompt_eval_count ?? inputTokens;
        outputTokens = chunk.eval_count ?? outputTokens;
      }
    }

    this.assertStreamCompleted(completed);

    yield {
      type: 'done',
      result: {
        content: text.trim(),
        toolCalls,
        provider: this.provider,
        modelName: resolvedModel,
        usage: { inputTokens, outputTokens },
        finishReason,
        latencyMs: Date.now() - startedAt,
      },
    };
  }

  private payload(request: CompletionRequest, stream: boolean): Record<string, unknown> {
    const options: Record<string, unknown> = { num_predict: request.maxTokens };
    if (request.temperature !== undefined) options.temperature = request.temperature;

    const payload: Record<string, unknown> = {
      model: request.modelName,
      stream,
      options,
      messages: [
        { role: 'system', content: request.systemPrompt },
        ...this.toWire(request.messages),
      ],
    };

    if (request.tools?.length) {
      payload.tools = request.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    return payload;
  }

  private extractCalls(calls: OllamaToolCall[] | undefined, offset = 0): ToolCall[] {
    return (calls ?? []).map((call, i) => {
      const raw = call.function?.arguments;
      const args =
        typeof raw === 'string' ? ((safeParse(raw) as Record<string, unknown>) ?? {}) : (raw ?? {});
      return {
        id: this.synthesizeCallId(call.function?.name ?? 'tool', offset + i),
        name: call.function?.name ?? '',
        arguments: args,
      };
    });
  }

  private toWire(messages: RuntimeMessage[]): Record<string, unknown>[] {
    return messages.map((message) => {
      if (message.role === 'tool' && message.toolResult) {
        return {
          role: 'tool',
          tool_name: message.toolResult.name,
          content: message.toolResult.content,
        };
      }

      const wire: Record<string, unknown> = { role: message.role, content: message.content };
      if (message.toolCalls?.length) {
        wire.tool_calls = message.toolCalls.map((call) => ({
          function: { name: call.name, arguments: call.arguments },
        }));
      }
      return wire;
    });
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function safeParse(raw: string): any | null {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
