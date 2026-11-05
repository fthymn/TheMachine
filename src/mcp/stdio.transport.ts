import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import {
  IMcpTransport,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
} from './mcp.types';

/** Ceiling on un-newlined output from an untrusted server. */
const MAX_CARRY_BYTES = 1024 * 1024;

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
  private carry = '';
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

    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => this.consume(chunk));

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

  private consume(chunk: string): void {
    this.carry += chunk;

    // A server that emits bytes without a newline — or writes binary to
    // stdout — would otherwise grow one string until the heap is gone.
    if (this.carry.length > MAX_CARRY_BYTES) {
      this.carry = '';
      this.failAll(
        new Error(`MCP server emitted over ${MAX_CARRY_BYTES} bytes with no newline`),
      );
      void this.close();
      return;
    }

    const lines = this.carry.split('\n');
    this.carry = lines.pop() ?? '';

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
