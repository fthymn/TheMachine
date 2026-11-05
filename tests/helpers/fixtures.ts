import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { AgentProvider, Agent, RoomMessage } from '../../src/models';
import { resetPersistenceForTests } from '../../src/repositories';
import { agentService } from '../../src/services/agent.service';
import { projectService } from '../../src/services/project.service';
import { toolRegistry } from '../../src/tools/tool.registry';
import { runtimeRegistry } from '../../src/runtime/runtime.registry';
import {
  CompletionRequest,
  CompletionResult,
  IAgentRuntime,
  StreamEvent,
  ToolCall,
} from '../../src/runtime/runtime.types';

/** The seed roster, as a fixture. */
export const ROSTER: Array<[string, string, AgentProvider]> = [
  ['Claude Opus', 'Software Architect', AgentProvider.ANTHROPIC],
  ['Claude Sonnet', 'Lead Developer', AgentProvider.ANTHROPIC],
  ['Gemini', 'QA Tester', AgentProvider.GOOGLE],
  ['GPT', 'Product Manager', AgentProvider.OPENAI],
];

/**
 * ScriptedRuntime — replays a queue of results and records every request
 * it was given, so a test can assert on what the orchestrator *sent* as
 * well as what it did with the reply.
 */
export class ScriptedRuntime implements IAgentRuntime {
  readonly seen: CompletionRequest[] = [];

  constructor(
    readonly provider: AgentProvider,
    private readonly script: Array<{ content?: string; toolCalls?: ToolCall[]; throws?: string }> = [],
  ) {}

  isConfigured(): boolean {
    return true;
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    this.seen.push(structuredClone(request));
    const next = this.script.shift() ?? {};
    if (next.throws) throw new Error(next.throws);
    return this.result(next.content ?? 'ok', next.toolCalls ?? []);
  }

  async *stream(request: CompletionRequest): AsyncIterable<StreamEvent> {
    this.seen.push(structuredClone(request));
    const next = this.script.shift() ?? {};
    if (next.throws) throw new Error(next.throws);

    const content = next.content ?? 'ok';
    // Chunked so delta handling is exercised, not just the final result.
    for (const word of content.split(' ').filter(Boolean)) {
      yield { type: 'delta', text: `${word} ` };
    }
    yield { type: 'done', result: this.result(content, next.toolCalls ?? []) };
  }

  private result(content: string, toolCalls: ToolCall[]): CompletionResult {
    return {
      content,
      toolCalls,
      provider: this.provider,
      modelName: 'test-model',
      usage: { inputTokens: 10, outputTokens: 20 },
      finishReason: 'end_turn',
      latencyMs: 1,
    };
  }
}

/** A tool that records its calls, for asserting the loop fed it correctly. */
export function recordingTool(name = 'test_tool') {
  const calls: Array<Record<string, unknown>> = [];
  return {
    calls,
    tool: {
      definition: {
        name,
        description: 'Test tool',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      },
      async execute(args: Record<string, unknown>) {
        calls.push(args);
        return { content: `result(${JSON.stringify(args)})`, isError: false };
      },
    },
  };
}

/**
 * Creates a real vault directory under a real VAULT_BASE_DIR and points
 * the config at it.
 *
 * Vault roots arrive over the API, so they are confined to
 * VAULT_BASE_DIR — a test that wants a vault has to satisfy the same
 * check production does, rather than asserting against a path that no
 * longer resolves.
 */
export async function makeConfinedVault(name = 'notes'): Promise<string> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-base-'));
  const vault = path.join(base, name);
  await fs.mkdir(vault, { recursive: true });
  process.env.VAULT_BASE_DIR = base;
  // env is read at import time, so the cached module has to be dropped.
  delete require.cache[require.resolve('../../src/config/env')];
  return vault;
}

/** Fresh in-memory persistence plus a one-agent or full-roster project. */
export async function freshProject(
  options: { agents?: number; vaultPath?: string | null } = {},
): Promise<{ projectId: string; agents: Agent[] }> {
  resetPersistenceForTests();
  const count = options.agents ?? 1;
  const agents: Agent[] = [];

  for (const [name, title, provider] of ROSTER.slice(0, count)) {
    agents.push(
      await agentService.create({
        name,
        title,
        backstory: `You are ${name}.`,
        provider,
        modelName: 'test-model',
        isActive: true,
      }),
    );
  }

  const project = await projectService.create({
    name: 'Test Project',
    description: 'fixture',
    ...(options.vaultPath !== undefined ? { obsidianVaultPath: options.vaultPath } : {}),
  });
  await projectService.assignTeam(project.id, { agentIds: agents.map((a) => a.id) });

  return { projectId: project.id, agents };
}

/** Clears registries so suites don't leak tools or runtimes into each other. */
export function resetRegistries(): void {
  for (const definition of toolRegistry.definitions()) toolRegistry.unregister(definition.name);
  void runtimeRegistry;
}

export function message(
  overrides: Partial<RoomMessage> = {},
): RoomMessage {
  return {
    id: 'm1',
    projectId: 'p1',
    senderId: 'human',
    senderType: 'human',
    content: 'merhaba',
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}
