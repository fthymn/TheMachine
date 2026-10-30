import { EntityId } from '../models';
import { ToolDefinition } from '../runtime/runtime.types';

/** Who is calling a tool and in what room — tools are scoped, not global. */
export interface ToolContext {
  projectId: EntityId;
  agentId: EntityId;
  agentName: string;
}

/** Normalized outcome of running a tool. */
export interface ToolExecution {
  content: string;
  isError: boolean;
}

/**
 * ITool — anything an agent can invoke.
 *
 * Implementations declare themselves with a JSON Schema and run with a
 * room-scoped context. An MCP server's tools, a local filesystem bridge
 * and a built-in utility all arrive through this one interface, so the
 * orchestrator never learns where a capability comes from.
 */
export interface ITool {
  readonly definition: ToolDefinition;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecution>;
}
