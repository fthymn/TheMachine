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
 * Shared plumbing for every adapter: timeouts, cancellation, JSON POST,
 * streaming line framing, and uniform error mapping. Uses Node 18+
 * native fetch rather than vendor SDKs.
 *
 * Why no SDKs: four SDKs means four dependency trees, four release
 * cadences and four sets of breaking changes for what is ultimately a
 * JSON POST. The wire formats are stable and small; owning them keeps
 * the dependency surface minimal and the adapters readable.
 *
 * ## Cancellation, and the bug that made it necessary
 *
 * The first version of this file cleared its abort timer in a `finally`
 * as soon as the response *headers* arrived, then dropped the controller.
 * Every stream body was therefore consumed with no timeout and nothing
 * able to abort it. A reliability review traced the consequence: a
 * provider that answers 200 and then stalls — half-open TCP, a hung
 * inference, a load balancer holding the connection — leaves
 * `for await (const chunk of response.body)` pending forever, so the
 * orchestrator's `finally { locks.delete(projectId) }` never runs and
 * that room returns 409 until the process restarts. One stalled socket
 * bricked a room.
 *
 * So the controller now outlives the body read, under two deadlines:
 *   - an idle timeout, re-armed on every chunk, which catches a stream
 *     that stops producing without closing; and
 *   - an absolute deadline, so a provider that trickles one byte per
 *     second forever cannot hold a turn open indefinitely.
 * Both abort the underlying request rather than merely rejecting the
 * promise, which is the difference between cancelling work and
 * abandoning it.
 */
export abstract class BaseRuntime implements IAgentRuntime {
  abstract readonly provider: AgentProvider;

  /** Overridden to false by a provider whose API has no tool_choice. */
  readonly supportsToolChoice: boolean = true;

  abstract isConfigured(): boolean;
  abstract complete(request: CompletionRequest): Promise<CompletionResult>;
  abstract stream(request: CompletionRequest): AsyncIterable<StreamEvent>;

  /** POSTs JSON and parses the body under the same deadline as the request. */
  protected async postJson<T>(
    url: string,
    body: unknown,
    headers: Record<string, string>,
  ): Promise<T> {
    const call = await this.post(url, body, headers);
    try {
      const text = await this.readCapped(call.response);
      return JSON.parse(text) as T;
    } catch (err) {
      throw this.asAppError(err);
    } finally {
      // Abort even on success: it releases the connection rather than
      // leaving it pinned until garbage collection.
      call.dispose();
    }
  }

  /**
   * POSTs and yields the response body as decoded lines.
   *
   * Every streaming provider frames its output as newline-delimited
   * text — SSE for three of them, bare JSON objects for Ollama — so the
   * chunk-boundary handling belongs here rather than in each adapter.
   * Network chunks split mid-line routinely; the carry buffer is what
   * keeps a half-arrived JSON object from being parsed.
   *
   * The carry buffer is capped: a provider that emits a large payload
   * with no newline, or writes binary, would otherwise grow one string
   * until the heap is exhausted.
   *
   * Two things about that cap are easy to get wrong, and both were:
   *
   *   - **The unit.** `maxLineBytes` compared against `carry.length` is a
   *     byte ceiling measured in UTF-16 code units, so the real bound is
   *     the text's own encoding — roughly 2x looser for Turkish, 3x for
   *     CJK. The counter below measures UTF-8 bytes on BOTH sides, and it
   *     is maintained by addition and subtraction rather than re-measured,
   *     so both sides must take their figure from the same representation.
   *     Adding raw input bytes while subtracting decoded lengths drifts
   *     without limit, because one invalid byte decodes to U+FFFD (three
   *     bytes) and nothing ever resets the count.
   *   - **The quantity.** Checking "previous tail plus this whole chunk"
   *     against a per-line ceiling refuses ordinary traffic: the figure
   *     depends on how the provider chunks its output, which is not a
   *     property of the data. The per-line ceiling is checked against a
   *     LINE, and the retained tail is checked separately.
   *
   * And the scan is linear: only the newly decoded piece is searched for
   * newlines. `carry.split('\n')` rescans every byte already held on
   * every chunk, which is quadratic in the length of one long line.
   */
  protected async *postLines(
    url: string,
    body: unknown,
    headers: Record<string, string>,
  ): AsyncGenerator<string> {
    const call = await this.post(url, body, headers);
    if (!call.response.body) {
      call.dispose();
      throw new AppError(`[${this.provider}] streaming response had no body`, 502);
    }

    const decoder = new TextDecoder();
    const ceiling = env.orchestration.maxLineBytes;
    let carry = '';
    let carryBytes = 0;

    const tooLong = (bytes: number): AppError =>
      new AppError(
        `[${this.provider}] stream line exceeded ${ceiling} bytes (${bytes})`,
        502,
      );

    try {
      for await (const chunk of call.response.body as unknown as AsyncIterable<Uint8Array>) {
        call.touch(); // progress: re-arm the idle timeout
        const decoded = decoder.decode(chunk, { stream: true });
        carryBytes += Buffer.byteLength(decoded, 'utf-8');

        // Only the newly decoded piece is searched, and only forwards, so
        // each character is examined once over the whole stream.
        let from = 0;
        let newline = decoded.indexOf('\n', from);
        while (newline !== -1) {
          // `carry` is non-empty only for the first line of a chunk, so
          // this concatenation happens at most once per chunk.
          const line = carry + decoded.slice(from, newline);
          carry = '';
          const lineBytes = Buffer.byteLength(line, 'utf-8');
          carryBytes -= lineBytes + 1; // the line, plus its newline byte

          // Checked BEFORE the yield: an over-ceiling line that is handed
          // to the adapter anyway is the defect the cap exists to stop.
          if (lineBytes > ceiling) throw tooLong(lineBytes);

          const trimmed = line.trim();
          if (trimmed) yield trimmed;

          from = newline + 1;
          newline = decoded.indexOf('\n', from);
        }
        carry += decoded.slice(from);

        // The retained tail is its own quantity: a line still arriving is
        // not yet a line, and this is the bound on holding it.
        if (carryBytes > ceiling) throw tooLong(carryBytes);
      }

      // The decoder may hold bytes of a character split across the last
      // chunk boundary; they are part of the tail and count toward it.
      const flushed = decoder.decode();
      carryBytes += Buffer.byteLength(flushed, 'utf-8');
      if (carryBytes > ceiling) throw tooLong(carryBytes);

      const tail = (carry + flushed).trim();
      if (tail) yield tail;
    } catch (err) {
      throw this.asAppError(err);
    } finally {
      // Runs on early return too — an adapter that stops consuming must
      // not leave the request open.
      call.dispose();
    }
  }

  /** Strips the `data: ` prefix from an SSE line; returns null for non-data lines. */
  protected sseData(line: string): string | null {
    if (!line.startsWith('data:')) return null;
    const payload = line.slice(5).trim();
    return payload && payload !== '[DONE]' ? payload : null;
  }

  /**
   * Shared request path. Returns the response plus the handles needed to
   * keep it under a deadline while its body is read.
   */
  private async post(
    url: string,
    body: unknown,
    headers: Record<string, string>,
  ): Promise<ProviderCall> {
    const controller = new AbortController();
    const startedAt = Date.now();
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    /**
     * Arms the idle timeout, clamped to whatever is left of the absolute
     * budget.
     *
     * Without the clamp the ceiling was not a ceiling: `touch()` only
     * *checked* the deadline when a chunk arrived and then re-armed a
     * full idle window, so the real bound was deadline + idle + one
     * inter-chunk gap — and an operator setting PROVIDER_TIMEOUT_MS
     * above PROVIDER_STREAM_DEADLINE_MS removed the deadline entirely.
     */
    const armIdle = (): void => {
      if (disposed) return;
      if (idleTimer) clearTimeout(idleTimer);

      const remaining = env.orchestration.streamDeadlineMs - (Date.now() - startedAt);
      if (remaining <= 0) {
        controller.abort();
        return;
      }
      idleTimer = setTimeout(
        () => controller.abort(),
        Math.min(env.orchestration.requestTimeoutMs, remaining),
      );
    };

    const touch = (): void => armIdle();

    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      if (idleTimer) clearTimeout(idleTimer);
      controller.abort();
    };

    armIdle();

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        dispose();
        throw new AppError(
          // The provider's own body is logged rather than returned: it can
          // carry base URLs and provider-side detail a caller should not see.
          `[${this.provider}] provider returned ${response.status}`,
          response.status >= 500 ? 502 : 400,
          { detail: truncate(detail) },
        );
      }

      return { response, touch, dispose };
    } catch (err) {
      dispose();
      throw this.asAppError(err);
    }
  }

  /**
   * Reads a non-streaming body, enforcing the ceiling *while* reading.
   *
   * `await response.text()` buffers everything first, so the cap only
   * rejected what had already been allocated — which is no protection
   * at all against the malformed provider the class doc credits it with
   * stopping. Reading chunk by chunk and aborting at the limit is.
   */
  private async readCapped(response: Response): Promise<string> {
    const limit = env.orchestration.maxResponseBytes;
    if (!response.body) return '';

    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;

    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      bytes += chunk.byteLength;
      if (bytes > limit) {
        throw new AppError(
          `[${this.provider}] response exceeded ${limit} bytes`,
          502,
        );
      }
      text += decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
  }

  private asAppError(err: unknown): AppError {
    if (err instanceof AppError) return err;
    if (err instanceof Error && err.name === 'AbortError') {
      return new AppError(
        `[${this.provider}] request timed out or was cancelled`,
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

  /**
   * Raised by an adapter when its stream ended without the vendor's
   * terminal event.
   *
   * This is not pedantry: a mid-stream TCP reset ends the line loop
   * normally, so without this check a half-sentence became the agent's
   * durable room message, was spoken aloud, fed to the next agent as
   * context and summarized into long-term memory — all reported as a
   * successful turn.
   */
  protected assertStreamCompleted(completed: boolean): void {
    if (!completed) {
      throw new AppError(
        `[${this.provider}] stream ended before completion — treating the partial reply as failed`,
        502,
      );
    }
  }

  /** Adapters that need a tool-call id but whose vendor doesn't issue one. */
  protected synthesizeCallId(name: string, index: number): string {
    return `${this.provider}-${name}-${index}`;
  }
}

interface ProviderCall {
  response: Response;
  /** Signals progress, re-arming the idle timeout. */
  touch(): void;
  /** Cancels the request and clears timers. Idempotent. */
  dispose(): void;
}

function truncate(text: string, limit = 300): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
