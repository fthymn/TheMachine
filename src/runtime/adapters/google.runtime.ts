import { env } from '../../config/env';
import { AgentProvider } from '../../models';
import { BaseRuntime } from '../base.runtime';
import { AppError } from '../../utils/app-error';
import {
  CompletionRequest,
  CompletionResult,
  RuntimeMessage,
  StreamEvent,
  ToolCall,
} from '../runtime.types';

interface GooglePart {
  text?: string;
  /** Gemini 2.5 marks reasoning parts. They are not the agent's reply. */
  thought?: boolean;
  functionCall?: { name?: string; args?: Record<string, unknown> };
}

interface GoogleResponse {
  candidates?: Array<{ content?: { parts?: GooglePart[] }; finishReason?: string }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
}

/**
 * GoogleRuntime
 * Vendor traits: the assistant role is called 'model'; turns are
 * `contents` with a `parts` array; the system prompt lives in
 * `systemInstruction`; tool calls are `functionCall` parts with **no id**
 * (so ids are synthesized and matched back by name); results are
 * `functionResponse` parts sent under the user role.
 */
export class GoogleRuntime extends BaseRuntime {
  readonly provider = AgentProvider.GOOGLE;

  isConfigured(): boolean {
    return Boolean(env.providers.google.apiKey);
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    this.assertConfigured();
    const startedAt = Date.now();

    const data = await this.postJson<GoogleResponse>(
      this.url(request.modelName, false),
      this.payload(request),
      this.headers(),
    );

    const candidate = data.candidates?.[0];
    const parts = candidate?.content?.parts ?? [];

    return {
      content: parts.filter((p) => !p.thought).map((p) => p.text ?? '').join('').trim(),
      toolCalls: this.extractCalls(parts),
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

  async *stream(request: CompletionRequest): AsyncIterable<StreamEvent> {
    this.assertConfigured();
    const startedAt = Date.now();

    let text = '';
    let finishReason: string | null = null;
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    const toolCalls: ToolCall[] = [];
    /** Set by a candidate's finishReason; a truncated stream never has one. */
    let completed = false;

    for await (const line of this.postLines(
      this.url(request.modelName, true),
      this.payload(request),
      this.headers(),
    )) {
      const raw = this.sseData(line);
      if (!raw) continue;

      const chunk = safeParse(raw) as GoogleResponse | null;
      if (!chunk) continue;

      inputTokens = chunk.usageMetadata?.promptTokenCount ?? inputTokens;
      outputTokens = chunk.usageMetadata?.candidatesTokenCount ?? outputTokens;

      if (chunk.promptFeedback?.blockReason) {
        throw new AppError(
          `[google] prompt blocked: ${chunk.promptFeedback.blockReason}`,
          400,
        );
      }

      const candidate = chunk.candidates?.[0];
      if (candidate?.finishReason) {
        finishReason = candidate.finishReason;
        completed = true;
      }

      for (const part of candidate?.content?.parts ?? []) {
        // A thinking part streamed as a delta would be written into the
        // shared transcript as something the agent said.
        if (part.thought) continue;
        if (typeof part.text === 'string' && part.text) {
          text += part.text;
          yield { type: 'delta', text: part.text };
        }
        if (part.functionCall) {
          // Unlike text, function calls arrive whole rather than fragmented.
          toolCalls.push({
            id: this.synthesizeCallId(part.functionCall.name ?? 'tool', toolCalls.length),
            name: part.functionCall.name ?? '',
            arguments: part.functionCall.args ?? {},
          });
        }
      }
    }

    this.assertStreamCompleted(completed);

    yield {
      type: 'done',
      result: {
        content: text.trim(),
        toolCalls,
        provider: this.provider,
        modelName: request.modelName,
        usage: { inputTokens, outputTokens },
        finishReason,
        latencyMs: Date.now() - startedAt,
      },
    };
  }

  private url(modelName: string, stream: boolean): string {
    const method = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    // Google's docs use both "gemini-2.5-pro" and "models/gemini-2.5-pro".
    // Encoding the slash in the qualified form produced a 404, so the
    // prefix is stripped and only the bare name is encoded.
    const bare = modelName.replace(/^models\//, '');
    return (
      `${env.providers.google.baseUrl}/v1beta/models/` +
      `${encodeURIComponent(bare)}:${method}`
    );
  }

  /** Key travels in a header rather than a query string — keeps it out of logs. */
  private headers(): Record<string, string> {
    return { 'x-goog-api-key': env.providers.google.apiKey };
  }

  private payload(request: CompletionRequest): Record<string, unknown> {
    const generationConfig: Record<string, unknown> = {
      maxOutputTokens: request.maxTokens,
    };
    if (request.temperature !== undefined) {
      generationConfig.temperature = request.temperature;
    }

    const payload: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: request.systemPrompt }] },
      contents: this.toWire(request.messages),
      generationConfig,
    };

    if (request.tools?.length) {
      payload.tools = [
        {
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ];
      if (request.toolChoice === 'none') {
        payload.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
      }
    }
    return payload;
  }

  private extractCalls(parts: GooglePart[]): ToolCall[] {
    return parts
      .filter((p) => p.functionCall)
      .map((p, i) => ({
        id: this.synthesizeCallId(p.functionCall?.name ?? 'tool', i),
        name: p.functionCall?.name ?? '',
        arguments: p.functionCall?.args ?? {},
      }));
  }

  private toWire(messages: RuntimeMessage[]): Record<string, unknown>[] {
    const contents: Record<string, unknown>[] = [];

    for (const message of messages) {
      if (message.role === 'tool' && message.toolResult) {
        const part = {
          functionResponse: {
            name: message.toolResult.name,
            // Gemini expects an object, not a bare string.
            response: message.toolResult.isError
              ? { error: message.toolResult.content }
              : { result: message.toolResult.content },
          },
        };
        const previous = contents[contents.length - 1];
        if (previous?.role === 'user' && Array.isArray(previous.parts)) {
          (previous.parts as unknown[]).push(part);
        } else {
          contents.push({ role: 'user', parts: [part] });
        }
        continue;
      }

      const parts: unknown[] = [];
      if (message.content) parts.push({ text: message.content });
      for (const call of message.toolCalls ?? []) {
        parts.push({ functionCall: { name: call.name, args: call.arguments } });
      }
      if (parts.length === 0) continue;

      contents.push({ role: message.role === 'assistant' ? 'model' : 'user', parts });
    }

    return contents;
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
