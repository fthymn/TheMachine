import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import { env } from '../config/env';
import {
  IMcpTransport,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
} from './mcp.types';

/**
 * StdioTransport — runs an MCP server as a child process and speaks
 * newline-delimited JSON-RPC over its stdin/stdout.
 *
 * This is the transport most MCP servers ship with, including the
 * Obsidian ones. Two details matter:
 *   - Responses are correlated by id, not by order. A server may answer
 *     out of order or interleave notifications, so pending requests live
 *     in a map rather than a queue.
 *   - stdout chunks split mid-line. The carry buffer is the same
 *     problem the streaming adapters solve, for the same reason.
 */
export class StdioTransport implements IMcpTransport {
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<
    number,
    { resolve: (r: JsonRpcResponse) => void; reject: (e: Error) => void }
  >();

  constructor(
    private readonly command: string,
    private readonly args: string[] = [],
    private readonly extraEnv: Record<string, string> = {},
    private readonly timeoutMs = 30_000,
    /** How long a server gets to exit on SIGTERM before SIGKILL. */
    private readonly killGraceMs = 2_000,
  ) {}

  async start(): Promise<void> {
    const child = spawn(this.command, this.args, {
      // A minimal environment, not the parent's.
      //
      // An MCP server is another process, possibly hostile or
      // compromised; inheriting process.env handed it API_TOKEN, all
      // four provider keys and LIVEKIT_API_SECRET to read straight out
      // of its own environment and exfiltrate over its own network
      // access. No protocol interaction required.
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        LANG: process.env.LANG ?? 'C.UTF-8',
        TMPDIR: process.env.TMPDIR ?? '/tmp',
        ...this.extraEnv,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // No `setEncoding` on stdout: chunks arrive as Buffers so the bound
    // and the contents are measured in the same unit. A multi-byte
    // character split across a chunk boundary is reassembled in the tail
    // buffer before any `toString`, so nothing decodes a partial
    // character — which is what `setEncoding`'s StringDecoder was for.
    child.stdout.on('data', (chunk: Buffer) => this.consume(chunk));

    // A server's stderr is its log, not its protocol — surface it without
    // letting it corrupt the JSON-RPC stream.
    child.stderr.setEncoding('utf-8');
    child.stderr.on('data', (chunk: string) => {
      const line = chunk.trim();
      if (line) console.warn(`[MCP:${this.command}] ${line}`);
    });

    // `this.child` must be cleared here as well as in close(). Leaving
    // it set after the process died meant assertStarted() passed, the
    // next write hit a dead pipe, and the resulting EPIPE — with no
    // 'error' listener on stdin — became an uncaughtException that took
    // the whole server down: every room, every SSE subscriber, every
    // in-flight dispatch.
    child.on('exit', (code: number | null) => {
      this.child = null;
      this.failAll(new Error(`MCP server exited with code ${code}`));
    });
    child.on('error', (err: Error) => {
      this.child = null;
      this.failAll(err);
    });
    // A broken pipe is a normal way for a child to end. It must be
    // handled, not thrown.
    child.stdin.on('error', (err: Error) => {
      this.failAll(new Error(`MCP server stdin failed: ${err.message}`));
    });

    this.child = child;
  }

  async request(payload: JsonRpcRequest): Promise<JsonRpcResponse> {
    const child = this.assertStarted();

    return new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(payload.id);
        reject(new Error(`MCP request "${payload.method}" timed out`));
      }, this.timeoutMs);

      this.pending.set(payload.id, {
        resolve: (response) => {
          clearTimeout(timer);
          resolve(response);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      if (!child.stdin.writable) {
        this.pending.delete(payload.id);
        clearTimeout(timer);
        reject(new Error('MCP server stdin is closed'));
        return;
      }
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  async notify(payload: JsonRpcNotification): Promise<void> {
    const child = this.assertStarted();
    if (!child.stdin.writable) return; // nothing is waiting on a notification
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  /**
   * Stops the server.
   *
   * A bare kill() was not enough: a server that traps or ignores SIGTERM
   * — routine for Python servers with their own signal handling, or one
   * blocked in a syscall — survived as an orphan holding its stdio pipes
   * for the life of this process, with the transport no longer able to
   * observe it. So: close stdin, ask politely, then insist.
   */
  async close(): Promise<void> {
    this.failAll(new Error('MCP transport closed'));

    const child = this.child;
    this.child = null;
    if (!child) return;

    child.stdin.end();
    child.kill('SIGTERM');

    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();

      const forceTimer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, this.killGraceMs);

      child.once('exit', () => {
        clearTimeout(forceTimer);
        resolve();
      });
    });

    // Otherwise a late stdout chunk still reaches consume().
    child.stdout.removeAllListeners();
    child.stderr.removeAllListeners();
    child.stdin.removeAllListeners();
  }

  /**
   * The retained tail, as bytes rather than a string.
   *
   * Three defects live in the obvious version of this method, and a
   * third-party MCP server chooses every input that triggers them: it
   * decides how much it writes, whether it ever writes a newline, and how
   * its output is split into chunks.
   *
   *   - `this.carry.length > MAX_CARRY_BYTES` compares UTF-16 code units
   *     against a byte ceiling, so the real bound is the text's encoding.
   *   - `this.carry.split('\n')` rescans every byte already held on every
   *     chunk, so one newline-free payload delivered a byte at a time is
   *     quadratic — enough to block the event loop for minutes, which
   *     takes every room, every SSE subscriber, the health probe and this
   *     transport's own request timeout with it, since that timeout is a
   *     `setTimeout` that cannot fire while the loop is blocked.
   *   - Accumulating with `carry += chunk.slice(...)` and never flattening
   *     builds a V8 rope with one cell per chunk. The bound then holds on
   *     the TEXT and not on the heap: at one-byte writes the retained
   *     memory is tens of times the documented ceiling, because the cons
   *     cells are not counted by anything.
   *
   * A Buffer with doubling growth answers all three: the ceiling is in
   * the same unit as the contents, `indexOf(10)` scans only what has
   * arrived, and the retained heap is the buffer's capacity.
   */
  private tail = Buffer.alloc(0);
  private tailLength = 0;

  private appendToTail(chunk: Buffer): void {
    const needed = this.tailLength + chunk.length;
    if (needed > this.tail.length) {
      let capacity = Math.max(this.tail.length || 1024, 1024);
      while (capacity < needed) capacity *= 2;
      const grown = Buffer.alloc(capacity);
      this.tail.copy(grown, 0, 0, this.tailLength);
      this.tail = grown;
    }
    chunk.copy(this.tail, this.tailLength);
    this.tailLength = needed;
  }

  private resetTail(): void {
    this.tail = Buffer.alloc(0);
    this.tailLength = 0;
  }

  private consume(chunk: string | Buffer): void {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf-8');

    // Scan only what just arrived, and only forwards.
    const lines: string[] = [];
    let from = 0;
    let newline = bytes.indexOf(10, from);
    while (newline !== -1) {
      const line =
        this.tailLength > 0
          ? Buffer.concat([this.tail.subarray(0, this.tailLength), bytes.subarray(from, newline)])
          : bytes.subarray(from, newline);
      this.resetTail();
      lines.push(line.toString('utf-8'));
      from = newline + 1;
      newline = bytes.indexOf(10, from);
    }
    if (from < bytes.length) this.appendToTail(bytes.subarray(from));

    // The complete lines this chunk delivered are dispatched FIRST.
    //
    // They are whole messages that arrived under the bound, and refusing
    // them because of what followed them in the same chunk would make
    // this transport's behaviour depend on how the server flushed its
    // stdout — the same byte stream would succeed or fail according to its
    // framing. The bound is on the retained tail, which is the thing that
    // can grow without limit.
    this.dispatch(lines);

    if (this.tailLength > env.mcp.maxLineBytes) {
      this.resetTail();
      const fault = new Error(
        `MCP server emitted over ${env.mcp.maxLineBytes} bytes with no newline`,
      );
      this.failAll(fault);
      void this.close();
      // KNOWN GAP, not yet closed: this close is silent. `McpManager`
      // withdraws a server's tools only from its own disconnect path, so
      // after this fault the server stays advertised as connected with
      // its tools still registered, and every later call to them answers
      // "MCP transport not started". Closing that needs a close
      // announcement on the transport interface and a handler in the
      // manager, which is a separate change with its own test rather
      // than a rider on this one.
    }
  }

  private dispatch(lines: string[]): void {
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      let message: JsonRpcResponse;
      try {
        message = JSON.parse(trimmed) as JsonRpcResponse;
      } catch {
        console.warn(`[MCP:${this.command}] unparsable line dropped`);
        continue;
      }

      // Server-initiated notifications have no id; nothing is waiting.
      if (typeof message.id !== 'number') continue;

      const waiter = this.pending.get(message.id);
      if (waiter) {
        this.pending.delete(message.id);
        waiter.resolve(message);
      }
    }
  }

  private failAll(err: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(err);
    this.pending.clear();
  }

  private assertStarted(): ChildProcessWithoutNullStreams {
    if (!this.child) throw new Error('MCP transport not started');
    return this.child;
  }
}
