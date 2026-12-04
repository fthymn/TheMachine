import { env } from '../config/env';
import { roomEvents } from '../events/room-events';
import { Agent, EntityId, RoomMessage, RoomState } from '../models';
import { runtimeRegistry } from '../runtime/runtime.registry';
import {
  CompletionRequest,
  CompletionResult,
  RuntimeMessage,
  ToolCall,
  ToolResult,
} from '../runtime/runtime.types';
import { toolRegistry } from '../tools/tool.registry';
import { memoryService } from '../memory/memory.service';
import { speechService, SpeechClip } from '../speech/speech.service';
import { AppError, ValidationError } from '../utils/app-error';
import { buildTranscript, extractMentions } from '../utils/transcript';
import { projectService } from './project.service';

/** How the orchestrator picks who speaks next. */
export type RoutingStrategy =
  /** Only agents named with @Mention reply; falls back to 'round_robin' if none matched. */
  | 'directed'
  /** One agent replies — the active roster member after the last speaker. */
  | 'round_robin'
  /** Every active agent replies once, in roster order. */
  | 'broadcast';

export interface DispatchInput {
  content: string;
  senderId?: EntityId;
  senderType?: RoomMessage['senderType'];
  strategy?: RoutingStrategy;
}

/** A tool invocation and its outcome, surfaced for audit. */
export interface ToolTrace {
  name: string;
  arguments: Record<string, unknown>;
  isError: boolean;
  resultPreview: string;
}

/** One agent's turn, including failures — a broken provider must not kill the room. */
export interface TurnOutcome {
  agentId: EntityId;
  agentName: string;
  /**
   * 'skipped' exists because broadcast on a roster larger than the turn
   * cap used to drop the remaining agents with no event, no field and no
   * warning — while the documented behaviour was "polls every active
   * agent once".
   */
  status: 'spoke' | 'failed' | 'skipped';
  message: RoomMessage | null;
  error: string | null;
  usage: CompletionResult['usage'] | null;
  latencyMs: number | null;
  /** Tools this agent ran while producing its answer. */
  tools: ToolTrace[];
  /** Audio of this reply, when speech is configured. Null otherwise. */
  speech: SpeechClip | null;
}

export interface DispatchResult {
  projectId: EntityId;
  inbound: RoomMessage;
  turns: TurnOutcome[];
  room: RoomState;
}

/**
 * OrchestratorService
 * ------------------------------------------------------------------
 * Owns the conversation loop: a message lands in a room, the
 * orchestrator decides which agents should answer, gives each one the
 * transcript from its own perspective, lets it use tools, and writes the
 * replies back.
 *
 * Four safeguards are deliberate:
 *   1. Per-room lock — concurrent dispatches would interleave turns and
 *      corrupt the transcript ordering.
 *   2. Turn cap — agents replying to agents is the point of the platform
 *      and also the way to burn a token budget in ninety seconds.
 *   3. Tool-iteration cap — a model can loop on a failing tool forever;
 *      after the cap it is asked to answer with what it has.
 *   4. Isolated failures — one unreachable provider or wedged tool
 *      degrades to a failed turn, not a 500 for the whole room.
 *
 * Turns always run through `stream()` rather than `complete()`. One code
 * path is less to get wrong, and live deltas cost nothing when nobody is
 * watching — `complete()` stays in the contract for non-room callers.
 */
export class OrchestratorService {
  /** projectId -> dispatch in flight. */
  private readonly locks = new Set<EntityId>();

  async dispatch(projectId: EntityId, input: DispatchInput): Promise<DispatchResult> {
    if (!input.content?.trim()) {
      throw new ValidationError('Message "content" is required');
    }

    // The request body reached here unvalidated, so a client could post
    // {senderType:'agent', senderId:'<a real agent id>'} and that line
    // was written into the durable transcript as that agent's own
    // utterance — and rendered back to it as its own `assistant` turn.
    // Agents speak through turns, never through this endpoint.
    if (input.senderId && input.senderId !== HUMAN_SENDER_ID) {
      throw new ValidationError(
        '"senderId" is not client-writable — a message posted here is the operator\'s',
      );
    }
    if (input.senderType && input.senderType !== 'human') {
      throw new ValidationError(
        '"senderType" must be "human" — agent and system messages are not client-writable',
      );
    }
    if (input.strategy && !STRATEGIES.includes(input.strategy)) {
      throw new ValidationError(
        `"strategy" must be one of: ${STRATEGIES.join(', ')}`,
      );
    }
    if (this.locks.has(projectId)) {
      throw new AppError('A dispatch is already in flight for this room', 409);
    }

    this.locks.add(projectId);
    try {
      return await this.runDispatch(projectId, input);
    } finally {
      // The lock is released first and nothing in here is awaited.
      //
      // The previous version awaited setActiveSpeaker before deleting
      // the lock, which re-created the very failure the provider
      // cancellation work was written to eliminate, one layer up: a
      // storage call that never settles meant the lock was never
      // released and the room returned 409 for good. A stalled write
      // must not be able to brick a room either.
      this.locks.delete(projectId);
      roomEvents.publish({ type: 'dispatch.finished', projectId });

      // Best-effort, and deliberately not awaited: a dispatch that threw
      // would otherwise leave activeSpeakerId pinned to whoever was
      // speaking, and no other code path clears it.
      //
      // So the release is eventual: a client reading the room in the
      // moment after a dispatch returns may still see the last speaker
      // holding the floor, and the room.updated event follows. That is
      // the right trade for presence state — the alternative was
      // awaiting a storage write before releasing the dispatch lock,
      // which let one wedged write return 409 for that room forever.
      void projectService
        .setActiveSpeaker(projectId, null)
        .then((meta) => roomEvents.publish({ type: 'room.updated', projectId, meta }))
        .catch(() => undefined);
    }
  }

  private async runDispatch(
    projectId: EntityId,
    input: DispatchInput,
  ): Promise<DispatchResult> {
    const workspace = await projectService.getWorkspace(projectId);
    const roster = workspace.activeAgents;
    // Labels come from the full team: a deactivated agent still appears
    // in the transcript and should keep its name.
    const everyone = workspace.team?.agents ?? roster;

    if (roster.length === 0) {
      throw new ValidationError(
        'Room has no active agents — assign a team before dispatching messages',
      );
    }

    // 1. Record the inbound message.
    //
    // Both fields are pinned, not just senderType. Pinning the type
    // alone left the hole open: buildTranscript keys self-detection on
    // senderId and speakerNames maps ids to agent names, so a request
    // carrying an agent's id — public via GET /api/agents — produced a
    // durable row that rendered to that agent as its own earlier words
    // and to everyone else under its name, then went into long-term
    // memory the same way. An operator's message is from the operator.
    const inbound = await projectService.pushRoomMessage(projectId, {
      senderId: HUMAN_SENDER_ID,
      senderType: 'human',
      content: input.content.trim(),
    });
    roomEvents.publish({ type: 'message.created', projectId, message: inbound });

    // 2. Decide who answers. Rotation reads the durable lastSpeakerId so a
    //    failing agent can't hold the floor forever.
    const selected = this.selectSpeakers(
      roster,
      input.content,
      input.strategy ?? 'directed',
      (await projectService.getRoom(projectId, 0)).lastSpeakerId,
    );
    const speakers = selected.slice(0, env.orchestration.maxTurnsPerDispatch);
    const skipped = selected.slice(env.orchestration.maxTurnsPerDispatch);

    // 3. Give each speaker the floor, sequentially — the transcript each
    //    agent sees must include what the previous agent just said.
    // Recalled once per dispatch, not per agent: every speaker is
    // answering the same inbound message, so the relevant memory is the
    // same and re-embedding the query per agent buys nothing.
    const memory = await memoryService.recallBlock(projectId, input.content);

    const turns: TurnOutcome[] = [];
    for (const agent of speakers) {
      turns.push(await this.takeTurn(projectId, agent, roster, memory, everyone));
    }

    // Reported rather than silently dropped.
    for (const agent of skipped) {
      turns.push({
        agentId: agent.id,
        agentName: agent.name,
        status: 'skipped',
        message: null,
        error: `Turn cap reached (${env.orchestration.maxTurnsPerDispatch} per dispatch)`,
        usage: null,
        latencyMs: null,
        tools: [],
        speech: null,
      });
    }

    // The floor is released in dispatch's `finally`, not here. Clearing
    // it at the end of the happy path as well meant this await sat
    // *inside* runDispatch — so a storage call that never settled kept
    // `finally` from ever running, and the lock release it now performs
    // first was unreachable. Verified: the second dispatch hung and the
    // third returned 409 forever.

    // Summarize into long-term memory *after* the answer is ready. The
    // operator should not wait on a note being written for a reply they
    // already have.
    memoryService.rememberInBackground(
      projectId,
      [inbound, ...turns.flatMap((t) => (t.message ? [t.message] : []))],
      this.speakerNames(everyone),
    );

    return {
      projectId,
      inbound,
      turns,
      room: await projectService.getRoom(projectId),
    };
  }

  /**
   * Runs a single agent's turn — including any tool round-trips — and
   * writes its reply into the room.
   */
  private async takeTurn(
    projectId: EntityId,
    agent: Agent,
    roster: Agent[],
    memory: string,
    everyone: Agent[],
  ): Promise<TurnOutcome> {
    // Awaited, unlike the release in dispatch's `finally`.
    //
    // The same call writes the durable lastSpeakerId that rotation reads
    // at the start of the next dispatch, so not awaiting it put the
    // round-robin guarantee into a race — and that guarantee took two
    // attempts to get right. Storage is on the critical path here by
    // design: every message push in this loop is awaited too, so a
    // wedged storage layer stalls a dispatch whatever this line does.
    // What matters, and what a review found broken, is that the lock is
    // released as soon as runDispatch settles rather than after another
    // awaited write.
    await projectService.setActiveSpeaker(projectId, agent.id);

    roomEvents.publish({
      type: 'turn.started',
      projectId,
      agentId: agent.id,
      agentName: agent.name,
    });

    const traces: ToolTrace[] = [];

    try {
      const room = await projectService.getRoom(
        projectId,
        env.orchestration.contextWindowMessages,
      );
      const messages = buildTranscript(agent, room.messageHistory, this.speakerNames(everyone));

      if (messages.length === 0) {
        throw new AppError('No usable conversation context for this turn', 422);
      }

      const { result, latencyMs } = await this.runAgentLoop(
        projectId,
        agent,
        messages,
        traces,
        memory,
      );

      if (!result.content) {
        // The system prompt invites an agent to say nothing when it has
        // nothing to add, so an empty reply after a completed stream is
        // an empty turn, not an outage.
        throw new AppError(
          'The agent produced no reply. It may have had nothing to add.',
          422,
        );
      }

      const reply = await projectService.pushRoomMessage(projectId, {
        senderId: agent.id,
        senderType: 'agent',
        content: result.content,
      });
      roomEvents.publish({ type: 'message.created', projectId, message: reply });
      roomEvents.publish({
        type: 'turn.completed',
        projectId,
        agentId: agent.id,
        usage: result.usage,
        latencyMs,
      });

      // Synthesized after the text is written and published, so a
      // streaming client renders the reply immediately and the audio
      // follows, while the REST response — still being assembled — can
      // carry the clip for a client that does not stream.
      const speech = await speechService.speakForAgent(agent, roster, result.content, projectId);
      if (speech) {
        roomEvents.publish({
          type: 'turn.speech',
          projectId,
          agentId: agent.id,
          messageId: reply.id,
          url: speech.url,
          voice: speech.voice,
          format: speech.format,
        });
      }

      return {
        agentId: agent.id,
        agentName: agent.name,
        status: 'spoke',
        message: reply,
        error: null,
        usage: result.usage,
        latencyMs,
        tools: traces,
        speech,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // The detail stays in the log: a provider's error body can carry
      // base URLs and upstream internals, and this message is returned
      // to the client and republished on the room stream.
      console.warn(
        JSON.stringify({
          at: new Date().toISOString(),
          level: 'warn',
          event: 'turn.failed',
          projectId,
          agent: agent.name,
          error: reason,
          detail: err instanceof AppError ? err.context : undefined,
        }),
      );
      roomEvents.publish({
        type: 'turn.failed',
        projectId,
        agentId: agent.id,
        error: reason,
      });

      return {
        agentId: agent.id,
        agentName: agent.name,
        status: 'failed',
        message: null,
        error: reason,
        usage: null,
        latencyMs: null,
        tools: traces,
        speech: null,
      };
    }
  }

  /**
   * The model/tool loop. Runs until the model answers without requesting
   * tools, or the iteration cap is hit — at which point tools are
   * withheld so the model must answer with what it has.
   *
   * Tool activity is published as events and returned in the turn's
   * trace, but is deliberately NOT written into the room transcript: a
   * file read is an agent's working-out, not conversation, and putting
   * every one into the shared history would crowd out the actual
   * discussion in every other agent's context window.
   */
  private async runAgentLoop(
    projectId: EntityId,
    agent: Agent,
    messages: RuntimeMessage[],
    traces: ToolTrace[],
    memory: string,
  ): Promise<{ result: CompletionResult; latencyMs: number }> {
    const runtime = runtimeRegistry.get(agent.provider);
    const systemPrompt = this.composeSystemPrompt(agent, memory);
    const startedAt = Date.now();

    const working = [...messages];
    /** Text the model produced before each tool call. */
    const preamble: string[] = [];

    for (let iteration = 0; ; iteration++) {
      const lastRound = iteration >= env.orchestration.maxToolIterations;
      const tools = toolRegistry.definitions();

      /*
       * Two ways to force an answer, because the providers differ.
       *
       * Anthropic and Google reject a request whose history still holds
       * tool blocks when no tools are declared, so for them tools stay
       * declared and are forbidden with tool_choice. Ollama has no
       * tool_choice at all but does accept that history with tools
       * omitted — so there, dropping them is the only option that
       * actually forbids anything. Claiming tool_choice support
       * everywhere left Ollama's forced round not forced.
       */
      const forbidTools = lastRound && runtime.supportsToolChoice;
      const sendTools = tools.length > 0 && (!lastRound || runtime.supportsToolChoice);

      const result = await this.streamOnce(projectId, agent, {
        systemPrompt,
        messages: working,
        modelName: agent.modelName,
        maxTokens: env.orchestration.defaultMaxTokens,
        ...(sendTools
          ? { tools, toolChoice: forbidTools ? ('none' as const) : ('auto' as const) }
          : {}),
      });

      if (result.toolCalls.length === 0 || lastRound) {
        return {
          result: preamble.length
            ? { ...result, content: [...preamble, result.content].filter(Boolean).join('\n\n') }
            : result,
          latencyMs: Date.now() - startedAt,
        };
      }

      // Kept, not dropped. This text was already streamed to watching
      // clients as turn.delta and then thrown away, so an SSE viewer and
      // a REST caller saw different conversations and re-reading the
      // room lost text the operator had watched appear.
      if (result.content) preamble.push(result.content);

      // Record what the model asked for, then feed the answers back.
      working.push({
        role: 'assistant',
        content: result.content,
        toolCalls: result.toolCalls,
      });

      for (const call of result.toolCalls) {
        const toolResult = await this.runTool(projectId, agent, call);
        traces.push({
          name: call.name,
          arguments: call.arguments,
          isError: toolResult.isError,
          resultPreview: preview(toolResult.content),
        });
        working.push({ role: 'tool', content: toolResult.content, toolResult });
      }
    }
  }

  /** Consumes a stream, republishing deltas, and returns the final result. */
  private async streamOnce(
    projectId: EntityId,
    agent: Agent,
    request: CompletionRequest,
  ): Promise<CompletionResult> {
    const runtime = runtimeRegistry.get(agent.provider);
    let final: CompletionResult | null = null;

    for await (const event of runtime.stream(request)) {
      if (event.type === 'delta') {
        roomEvents.publish({
          type: 'turn.delta',
          projectId,
          agentId: agent.id,
          text: event.text,
        });
      } else {
        final = event.result;
      }
    }

    if (!final) {
      throw new AppError(`[${agent.provider}] stream ended without a result`, 502);
    }
    return final;
  }

  private async runTool(
    projectId: EntityId,
    agent: Agent,
    call: ToolCall,
  ): Promise<ToolResult> {
    roomEvents.publish({ type: 'tool.called', projectId, agentId: agent.id, call });

    const result = await toolRegistry.execute(call, {
      projectId,
      agentId: agent.id,
      agentName: agent.name,
    });

    roomEvents.publish({
      type: 'tool.result',
      projectId,
      agentId: agent.id,
      name: result.name,
      isError: result.isError,
    });
    return result;
  }

  /**
   * Wraps the agent's backstory with room awareness: who else is present
   * and how to behave in a shared channel. The persona stays the agent's
   * own; this only adds the stage directions.
   */
  private composeSystemPrompt(agent: Agent, memory = ''): string {
    const lines = [
      agent.backstory,
      '',
      '--- ROOM CONTEXT ---',
      `You are ${agent.name}, the ${agent.title}, in a shared working room.`,
      'Messages are speaker-labelled. Reply only as yourself — never write another participant\'s lines.',
      'Be concise and concrete. Address teammates by name with @Name when you need their input.',
      'If nothing useful remains to add, say so briefly rather than padding.',
    ];

    if (toolRegistry.size > 0) {
      lines.push(
        '',
        'You have tools available. Use them to check facts and record decisions rather than',
        'guessing or asking a teammate to do it for you. After using a tool, say what you found',
        'or changed — teammates see your message, not your tool calls.',
      );
    }

    if (memory) lines.push('', memory);

    return lines.join('\n');
  }

  /** Picks the responders for this cycle. */
  private selectSpeakers(
    roster: Agent[],
    content: string,
    strategy: RoutingStrategy,
    lastSpeakerId: EntityId | null,
  ): Agent[] {
    if (strategy === 'broadcast') return [...roster];

    if (strategy === 'directed') {
      const mentions = extractMentions(content);
      if (mentions.length > 0) {
        const matched = roster.filter((agent) =>
          mentions.some((mention) => this.matchesMention(agent, mention)),
        );
        if (matched.length > 0) return matched;
      }
    }

    return [this.nextInRotation(roster, lastSpeakerId)];
  }

  /** Matches @Sonnet or @ClaudeSonnet against "Claude Sonnet". */
  private matchesMention(agent: Agent, mention: string): boolean {
    const full = agent.name.toLowerCase().replace(/\s+/g, '');
    const parts = agent.name.toLowerCase().split(/\s+/);
    return full === mention || parts.includes(mention);
  }

  private nextInRotation(roster: Agent[], lastSpeakerId: EntityId | null): Agent {
    const lastIndex = lastSpeakerId
      ? roster.findIndex((agent) => agent.id === lastSpeakerId)
      : -1;
    return roster[(lastIndex + 1) % roster.length];
  }

  private speakerNames(roster: Agent[]): Map<string, string> {
    const names = new Map<string, string>();
    for (const agent of roster) names.set(agent.id, `${agent.name} (${agent.title})`);
    names.set(HUMAN_SENDER_ID, 'Operator (Human)');
    return names;
  }
}

const STRATEGIES: RoutingStrategy[] = ['directed', 'round_robin', 'broadcast'];

/** The only sender id a client may write under. */
export const HUMAN_SENDER_ID = 'human';

export const orchestratorService = new OrchestratorService();

function preview(text: string, limit = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}
