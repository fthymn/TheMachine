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

interface OpenAIToolCall {
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIResponse {
  choices: Array<{
    message?: { content?: string; tool_calls?: OpenAIToolCall[] };
    finish_reason?: string | null;
  }>;
  model: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/**
 * OpenAIRuntime
 * Vendor traits: the system prompt is a message with role 'system';
 * tool arguments are a JSON *string* rather than an object; tool results
 * are messages with role 'tool'; streamed tool calls arrive as indexed
 * fragments that must be concatenated.
 */
export class OpenAIRuntime extends BaseRuntime {
  readonly provider = AgentProvider.OPENAI;

  isConfigured(): boolean {
    return Boolean(env.providers.openai.apiKey);
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    this.assertConfigured();
    const startedAt = Date.now();

    const data = await this.postJson<OpenAIResponse>(
      `${env.providers.openai.baseUrl}/v1/chat/completions`,
      this.payload(request, false),
      this.headers(),
    );

    const choice = data.choices?.[0];
    const toolCalls: ToolCall[] = (choice?.message?.tool_calls ?? []).map((call, i) => ({
      id: call.id ?? this.synthesizeCallId(call.function?.name ?? 'tool', i),
      name: call.function?.name ?? '',
      arguments: parseArgs(call.function?.arguments),
    }));

    return {
      content: (choice?.message?.content ?? '').trim(),
      toolCalls,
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

  async *stream(request: CompletionRequest): AsyncIterable<StreamEvent> {
    this.assertConfigured();
    const startedAt = Date.now();

    let text = '';
    let finishReason: string | null = null;
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;

    /** Streamed tool calls are keyed by their `index`, not their id. */
    const partials = new Map<number, { id: string; name: string; args: string }>();
    /**
     * Set by a finish_reason or the [DONE] sentinel. Without it a
     * mid-stream reset ends the loop normally and a partial reply is
     * returned as a completed turn.
     */
    let completed = false;
    /** The model the provider actually ran; sent on every chunk. */
    let resolvedModel = request.modelName;

    const payload = this.payload(request, true);
    payload.stream_options = { include_usage: true };

    for await (const line of this.postLines(
      `${env.providers.openai.baseUrl}/v1/chat/completions`,
      payload,
      this.headers(),
    )) {
      // sseData() returns null for the [DONE] sentinel, so it is checked
      // before the payload is unwrapped. The space after `data:` is
      // optional in SSE, and OpenAI-compatible proxies reachable through
      // OPENAI_BASE_URL do omit it — matching the exact string left
      // those streams relying on finish_reason alone.
      if (/^data:\s*\[DONE\]$/.test(line)) {
        completed = true;
        continue;
      }
      const raw = this.sseData(line);
      if (!raw) continue;

      const chunk = safeParse(raw);
      if (!chunk) continue;

      if (typeof chunk.model === 'string') resolvedModel = chunk.model;
      if (chunk.usage) {
        inputTokens = num(chunk.usage.prompt_tokens) ?? inputTokens;
        outputTokens = num(chunk.usage.completion_tokens) ?? outputTokens;
      }

      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
        completed = true;
      }

      const delta = choice.delta ?? {};
      if (typeof delta.content === 'string' && delta.content) {
        text += delta.content;
        yield { type: 'delta', text: delta.content };
      }

      for (const call of delta.tool_calls ?? []) {
        const index: number = call.index ?? 0;
        const partial = partials.get(index) ?? { id: '', name: '', args: '' };
        if (call.id) partial.id = call.id;
        if (call.function?.name) partial.name += call.function.name;
        if (call.function?.arguments) partial.args += call.function.arguments;
        partials.set(index, partial);
      }
    }

    const toolCalls: ToolCall[] = [...partials.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, partial]) => ({
        id: partial.id || this.synthesizeCallId(partial.name || 'tool', index),
        name: partial.name,
        arguments: parseArgs(partial.args),
      }));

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

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${env.providers.openai.apiKey}` };
  }

  private payload(request: CompletionRequest, stream: boolean): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      model: request.modelName,
      max_completion_tokens: request.maxTokens,
      messages: [
        { role: 'system', content: request.systemPrompt },
        ...this.toWire(request.messages),
      ],
      stream,
    };
    // max_completion_tokens is the current field and the one reasoning
    // models require; those same models reject `temperature`, so it is
    // only ever sent when a caller set it deliberately.
    if (request.temperature !== undefined) payload.temperature = request.temperature;
    if (request.tools?.length) {
      payload.tools = request.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
      if (request.toolChoice === 'none') payload.tool_choice = 'none';
    }
    return payload;
  }

  private toWire(messages: RuntimeMessage[]): Record<string, unknown>[] {
    return messages.map((message) => {
      if (message.role === 'tool' && message.toolResult) {
        return {
          role: 'tool',
          tool_call_id: message.toolResult.callId,
          content: message.toolResult.content,
        };
      }

      const wire: Record<string, unknown> = { role: message.role, content: message.content };
      if (message.toolCalls?.length) {
        wire.tool_calls = message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        }));
      }
      return wire;
    });
  }
}

/** Arguments are a JSON string on the wire; a malformed one must not kill the turn. */
function parseArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  const parsed = safeParse(raw);
  return parsed && typeof parsed === 'object' ? parsed : {};
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function safeParse(raw: string): any | null {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function num(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}
