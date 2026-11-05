import { env } from '../config/env';
import { ToolCall, ToolDefinition, ToolResult } from '../runtime/runtime.types';
import { ITool, ToolContext } from './tool.types';

/**
 * ToolRegistry
 * ------------------------------------------------------------------
 * Holds every capability agents can reach and runs them safely.
 *
 * "Safely" means three things, all of which exist because a tool is the
 * one part of a turn that touches the outside world:
 *   1. An unknown tool name returns an error result rather than throwing,
 *      so a hallucinated call becomes feedback the model can correct from
 *      instead of a dead turn.
 *   2. Every execution is bounded by a timeout — a wedged MCP server
 *      must not hold the room's dispatch lock open indefinitely. The
 *      timeout stops the room waiting; it cannot cancel work already
 *      running inside a tool, so a slow tool's late result is discarded
 *      rather than interrupted.
 *   3. Thrown errors are converted to error results, never propagated.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ITool>();

  register(tool: ITool): void {
    this.tools.set(tool.definition.name, tool);
  }

  /** Registers a batch, replacing any previous tools with the same names. */
  registerAll(tools: ITool[]): void {
    for (const tool of tools) this.register(tool);
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  /** Removes every tool whose name starts with `prefix` (e.g. a disconnected MCP server). */
  unregisterPrefix(prefix: string): number {
    let removed = 0;
    for (const name of [...this.tools.keys()]) {
      if (name.startsWith(prefix) && this.tools.delete(name)) removed++;
    }
    return removed;
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  /** The definitions handed to a provider as the `tools` parameter. */
  definitions(): ToolDefinition[] {
    return [...this.tools.values()].map((t) => t.definition);
  }

  get size(): number {
    return this.tools.size;
  }

  /** Runs one call and always returns a result the model can read. */
  async execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
    const tool = this.tools.get(call.name);

    if (!tool) {
      const available = [...this.tools.keys()].join(', ') || 'none';
      return {
        callId: call.id,
        name: call.name,
        content: `Unknown tool "${call.name}". Available tools: ${available}.`,
        isError: true,
      };
    }

    try {
      const execution = await withTimeout(
        tool.execute(call.arguments, ctx),
        env.tools.timeoutMs,
        `Tool "${call.name}" timed out after ${env.tools.timeoutMs}ms`,
      );
      return {
        callId: call.id,
        name: call.name,
        content: truncate(execution.content, env.tools.maxResultChars),
        isError: execution.isError,
      };
    } catch (err) {
      return {
        callId: call.id,
        name: call.name,
        content: err instanceof Error ? err.message : String(err),
        isError: true,
      };
    }
  }
}

export const toolRegistry = new ToolRegistry();

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * A tool that returns a whole vault file would otherwise blow the context
 * window. Truncation is announced so the model knows output was cut
 * rather than silently assuming it saw everything.
 */
function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n\n[... truncated ${text.length - limit} characters]`;
}
