import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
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
  ) {}

  async start(): Promise<void> {
    const child = spawn(this.command, this.args, {
      env: { ...process.env, ...this.extraEnv },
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

    child.on('exit', (code: number | null) =>
      this.failAll(new Error(`MCP server exited with code ${code}`)),
    );
    child.on('error', (err: Error) => this.failAll(err));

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

      child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  async notify(payload: JsonRpcNotification): Promise<void> {
    this.assertStarted().stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async close(): Promise<void> {
    this.failAll(new Error('MCP transport closed'));
    this.child?.kill();
    this.child = null;
  }

  private consume(chunk: string): void {
    this.carry += chunk;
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
