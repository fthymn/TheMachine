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

/**
 * The seed roster, plus two extras.
 *
 * The extras exist so a test can build a roster larger than
 * MAX_TURNS_PER_DISPATCH: with four agents and a cap of four, the
 * truncation path produced nothing and the test that claimed to cover
 * it asserted against an empty case.
 */
export const ROSTER: Array<[string, string, AgentProvider]> = [
  ['Claude Opus', 'Software Architect', AgentProvider.ANTHROPIC],
  ['Claude Sonnet', 'Lead Developer', AgentProvider.ANTHROPIC],
  ['Gemini', 'QA Tester', AgentProvider.GOOGLE],
  ['GPT', 'Product Manager', AgentProvider.OPENAI],
  ['Claude Haiku', 'Technical Writer', AgentProvider.ANTHROPIC],
  ['Llama', 'Site Reliability', AgentProvider.OLLAMA],
];

/**
 * ScriptedRuntime — replays a queue of results and records every request
 * it was given, so a test can assert on what the orchestrator *sent* as
 * well as what it did with the reply.
 */
export class ScriptedRuntime implements IAgentRuntime {
  /**
   * Streamed requests — the room's turns.
   *
   * Kept separate from `completions` because the background summarizer
   * uses complete(), and when it is pointed at the same provider a test
   * counting "provider calls" silently counted that too. One suite
   * chased a phantom seventh call before this split existed.
   */
  readonly seen: CompletionRequest[] = [];
  /** Non-streaming requests: summarization, and anything else off the turn path. */
  readonly completions: CompletionRequest[] = [];

  constructor(
    readonly provider: AgentProvider,
    private readonly script: Array<{ content?: string; toolCalls?: ToolCall[]; throws?: string }> = [],
    /** Set false to stand in for a provider with no tool_choice, like Ollama. */
    readonly supportsToolChoice: boolean = true,
  ) {}

  isConfigured(): boolean {
    return true;
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    this.completions.push(structuredClone(request));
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

/*
 * `makeConfinedVault` used to live here. It was called from nowhere and
 * was unsound twice over: it set VAULT_BASE_DIR with no restore, and
 * busting the require cache for config/env created a *second* live env
 * object while every already-loaded module kept a reference to the
 * first — so the mutation had no effect on them and any module loaded
 * afterwards disagreed with every module loaded before.
 *
 * The vault tests construct VaultService directly with an explicit base
 * directory instead, which needs no global mutation at all.
 */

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
