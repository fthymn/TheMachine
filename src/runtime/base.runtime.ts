import { env } from '../config/env';
import { AgentProvider } from '../models';
import { AppError } from '../utils/app-error';
import { CompletionRequest, CompletionResult, IAgentRuntime } from './runtime.types';

/**
 * BaseRuntime
 * ------------------------------------------------------------------
 * Shared plumbing for every adapter: timeouts, JSON POST, and uniform
 * error mapping. Uses Node 18+ native fetch rather than vendor SDKs.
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

  /** POSTs JSON with a timeout and maps transport/HTTP failures to AppError. */
  protected async postJson<T>(
    url: string,
    body: unknown,
    headers: Record<string, string>,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      env.orchestration.requestTimeoutMs,
    );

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

      return (await response.json()) as T;
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        throw new AppError(
          `[${this.provider}] request timed out after ${env.orchestration.requestTimeoutMs}ms`,
          504,
        );
      }
      throw new AppError(
        `[${this.provider}] request failed: ${err instanceof Error ? err.message : String(err)}`,
        502,
      );
    } finally {
      clearTimeout(timer);
    }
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
}

function truncate(text: string, limit = 300): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
