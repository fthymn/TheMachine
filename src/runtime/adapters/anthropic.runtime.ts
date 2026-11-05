import { env } from '../../config/env';
import { AgentProvider } from '../../models';
import { AppError } from '../../utils/app-error';
import { BaseRuntime } from '../base.runtime';
import {
  CompletionRequest,
  CompletionResult,
  RuntimeMessage,
  StreamEvent,
  ToolCall,
} from '../runtime.types';

interface AnthropicBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

interface AnthropicResponse {
  content: AnthropicBlock[];
  model: string;
  stop_reason: string | null;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/** Wire message shape for /v1/messages. */
interface WireMessage {
  role: 'user' | 'assistant';
  content: unknown[];
}

/**
 * AnthropicRuntime
 * Vendor traits: `system` is a top-level field (not a message); content
 * is a block array; tool calls are `tool_use` blocks and results are
 * `tool_result` blocks inside a *user* message; streaming delivers tool
 * arguments as partial JSON fragments that must be concatenated.
 */
export class AnthropicRuntime extends BaseRuntime {
  readonly provider = AgentProvider.ANTHROPIC;

  isConfigured(): boolean {
    return Boolean(env.providers.anthropic.apiKey);
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    this.assertConfigured();
    const startedAt = Date.now();

    const data = await this.postJson<AnthropicResponse>(
      `${env.providers.anthropic.baseUrl}/v1/messages`,
      this.payload(request, false),
      this.headers(),
    );

    const text = data.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('\n')
      .trim();

    const toolCalls: ToolCall[] = data.content
      .filter((b) => b.type === 'tool_use')
      .map((b, i) => ({
        id: b.id ?? this.synthesizeCallId(b.name ?? 'tool', i),
        name: b.name ?? '',
        arguments: b.input ?? {},
      }));

    return {
      content: text,
      toolCalls,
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

  async *stream(request: CompletionRequest): AsyncIterable<StreamEvent> {
    this.assertConfigured();
    const startedAt = Date.now();

    let text = '';
    let finishReason: string | null = null;
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;

    /** Tool arguments arrive as JSON fragments, keyed by content-block index. */
    const partials = new Map<number, { id: string; name: string; json: string }>();
    const toolCalls: ToolCall[] = [];
    /** Set by `message_stop`. Without it a mid-stream reset reads as success. */
    let completed = false;
    /** The model the provider actually ran, from message_start. */
    let resolvedModel = request.modelName;

    for await (const line of this.postLines(
      `${env.providers.anthropic.baseUrl}/v1/messages`,
      this.payload(request, true),
      this.headers(),
    )) {
      const payload = this.sseData(line);
      if (!payload) continue;

      const event = safeParse(payload);
      if (!event) continue;

      switch (event.type) {
        case 'message_start':
          inputTokens = num(event.message?.usage?.input_tokens);
          // CompletionResult.modelName means "what ran", not "what we
          // asked for" — and since every room turn streams, the resolved
          // name was never observed anywhere.
          if (typeof event.message?.model === 'string') resolvedModel = event.message.model;
          break;

        case 'content_block_start':
          if (event.content_block?.type === 'tool_use') {
            partials.set(event.index ?? 0, {
              id: event.content_block.id ?? this.synthesizeCallId('tool', event.index ?? 0),
              name: event.content_block.name ?? '',
              json: '',
            });
          }
          break;

        case 'content_block_delta': {
          const delta = event.delta ?? {};
          if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            text += delta.text;
            yield { type: 'delta', text: delta.text };
          } else if (delta.type === 'input_json_delta') {
            const partial = partials.get(event.index ?? 0);
            if (partial) partial.json += delta.partial_json ?? '';
          }
          break;
        }

        case 'content_block_stop': {
          const partial = partials.get(event.index ?? 0);
          if (partial) {
            toolCalls.push({
              id: partial.id,
              name: partial.name,
              // An empty fragment string means the tool takes no arguments.
              arguments: partial.json ? (safeParse(partial.json) ?? {}) : {},
            });
            partials.delete(event.index ?? 0);
          }
          break;
        }

        case 'message_delta':
          finishReason = event.delta?.stop_reason ?? finishReason;
          outputTokens = num(event.usage?.output_tokens) ?? outputTokens;
          break;

        case 'message_stop':
          completed = true;
          break;

        case 'error':
          throw new AppError(
            `[anthropic] stream error: ${event.error?.message ?? 'unknown'}`,
            502,
          );

        default:
          break;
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

  private headers(): Record<string, string> {
    return {
      'x-api-key': env.providers.anthropic.apiKey,
      'anthropic-version': env.providers.anthropic.apiVersion,
    };
  }

  private payload(request: CompletionRequest, stream: boolean): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      model: request.modelName,
      max_tokens: request.maxTokens,
      system: request.systemPrompt,
      messages: this.toWire(request.messages),
      stream,
    };
    if (request.temperature !== undefined) payload.temperature = request.temperature;
    if (request.tools?.length) {
      payload.tools = request.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
      // Declared but forbidden, rather than undeclared: dropping `tools`
      // while tool_use blocks remain in the history is a 400.
      if (request.toolChoice === 'none') payload.tool_choice = { type: 'none' };
    }
    return payload;
  }

  /**
   * Tool results are user-role `tool_result` blocks. Consecutive results
   * are merged into one user message so a parallel tool call doesn't
   * produce a run of same-role messages.
   */
  private toWire(messages: RuntimeMessage[]): WireMessage[] {
    const wire: WireMessage[] = [];

    for (const message of messages) {
      if (message.role === 'tool' && message.toolResult) {
        const block = {
          type: 'tool_result',
          tool_use_id: message.toolResult.callId,
          content: message.toolResult.content,
          is_error: message.toolResult.isError,
        };
        const previous = wire[wire.length - 1];
        if (previous?.role === 'user' && isToolResultMessage(previous)) {
          previous.content.push(block);
        } else {
          wire.push({ role: 'user', content: [block] });
        }
        continue;
      }

      const blocks: unknown[] = [];
      if (message.content) blocks.push({ type: 'text', text: message.content });
      for (const call of message.toolCalls ?? []) {
        blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments });
      }
      if (blocks.length === 0) continue;

      wire.push({ role: message.role === 'assistant' ? 'assistant' : 'user', content: blocks });
    }

    return wire;
  }
}

/**
 * True only for a non-empty block list that is all tool results.
 *
 * The length check is not redundant: `.every()` on an empty array is
 * true, which would have merged a tool_result into an unrelated user
 * message the first time an empty-content message reached here.
 */
function isToolResultMessage(message: WireMessage): boolean {
  return (
    message.content.length > 0 &&
    message.content.every((b) => (b as { type?: string }).type === 'tool_result')
  );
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
