import { env } from '../config/env';
import { AgentProvider } from '../models';
import { AppError } from '../utils/app-error';
import {
  CompletionRequest,
  CompletionResult,
  IAgentRuntime,
  StreamEvent,
} from './runtime.types';

/**
 * BaseRuntime
 * ------------------------------------------------------------------
 * Shared plumbing for every adapter: timeouts, JSON POST, streaming
 * line framing, and uniform error mapping. Uses Node 18+ native fetch
 * rather than vendor SDKs.
 *
 * Why no SDKs: four SDKs means four dependency trees, four release
 * cadences and four sets of breaking changes for what is ultimately a
 * JSON POST. The wire formats are stable and small; owning them keeps
 * the dependency surface minimal and the adapters readable.
 */
export abstract class BaseRuntime implements IAgentRuntime {
  abstract readonly provider: AgentProvider;

  abstract isConfigured(): boolean;
  abstract complete(request: CompletionRequest): Promise<CompletionResult>;
  abstract stream(request: CompletionRequest): AsyncIterable<StreamEvent>;

  /** POSTs JSON with a timeout and maps transport/HTTP failures to AppError. */
  protected async postJson<T>(
    url: string,
    body: unknown,
    headers: Record<string, string>,
  ): Promise<T> {
    const response = await this.post(url, body, headers);
    return (await response.json()) as T;
  }

  /**
   * POSTs and yields the response body as decoded lines.
   *
   * Every streaming provider frames its output as newline-delimited
   * text — SSE for three of them, bare JSON objects for Ollama — so the
   * chunk-boundary handling belongs here rather than in each adapter.
   * Network chunks split mid-line routinely; the carry buffer is what
   * keeps a half-arrived JSON object from being parsed.
   */
  protected async *postLines(
    url: string,
    body: unknown,
    headers: Record<string, string>,
  ): AsyncGenerator<string> {
    const response = await this.post(url, body, headers);
    if (!response.body) {
      throw new AppError(`[${this.provider}] streaming response had no body`, 502);
    }

    const decoder = new TextDecoder();
    let carry = '';

    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        carry += decoder.decode(chunk, { stream: true });
        const lines = carry.split('\n');
        carry = lines.pop() ?? ''; // last element is an incomplete line
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed) yield trimmed;
        }
      }
      const tail = carry.trim();
      if (tail) yield tail;
    } catch (err) {
      throw this.asAppError(err);
    }
  }

  /** Strips the `data: ` prefix from an SSE line; returns null for non-data lines. */
  protected sseData(line: string): string | null {
    if (!line.startsWith('data:')) return null;
    const payload = line.slice(5).trim();
    return payload && payload !== '[DONE]' ? payload : null;
  }

  /** Shared request path for both JSON and streaming calls. */
  private async post(
    url: string,
    body: unknown,
    headers: Record<string, string>,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), env.orchestration.requestTimeoutMs);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new AppError(
          `[${this.provider}] provider returned ${response.status}: ${truncate(detail)}`,
          response.status >= 500 ? 502 : 400,
        );
      }

      return response;
    } catch (err) {
      throw this.asAppError(err);
    } finally {
      // The timer only guards connection setup and headers; a streaming body
      // is consumed after this returns, so holding the timeout would abort
      // every long generation.
      clearTimeout(timer);
    }
  }

  private asAppError(err: unknown): AppError {
    if (err instanceof AppError) return err;
    if (err instanceof Error && err.name === 'AbortError') {
      return new AppError(
        `[${this.provider}] request timed out after ${env.orchestration.requestTimeoutMs}ms`,
        504,
      );
    }
    return new AppError(
      `[${this.provider}] request failed: ${err instanceof Error ? err.message : String(err)}`,
      502,
    );
  }

  /** Guard used by adapters before touching the network. */
  protected assertConfigured(): void {
    if (!this.isConfigured()) {
      throw new AppError(
        `[${this.provider}] runtime is not configured — check the provider credentials in .env`,
        503,
      );
    }
  }

  /** Adapters that need a tool-call id but whose vendor doesn't issue one. */
  protected synthesizeCallId(name: string, index: number): string {
    return `${this.provider}-${name}-${index}`;
  }
}

function truncate(text: string, limit = 300): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
