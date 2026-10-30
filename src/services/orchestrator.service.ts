import { env } from '../config/env';
import { Agent, EntityId, RoomMessage, RoomState } from '../models';
import { runtimeRegistry } from '../runtime/runtime.registry';
import { CompletionResult } from '../runtime/runtime.types';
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

/** One agent's turn, including failures — a broken provider must not kill the room. */
export interface TurnOutcome {
  agentId: EntityId;
  agentName: string;
  status: 'spoke' | 'failed';
  message: RoomMessage | null;
  error: string | null;
  usage: CompletionResult['usage'] | null;
  latencyMs: number | null;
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
 * transcript from its own perspective, and writes the replies back.
 *
 * Three safeguards are deliberate:
 *   1. Per-room lock — concurrent dispatches would interleave turns and
 *      corrupt the transcript ordering.
 *   2. Turn cap — agents replying to agents is the point of the platform
 *      and also the way to burn a token budget in ninety seconds.
 *   3. Isolated failures — one unreachable provider degrades to a failed
 *      turn, not a 500 for the whole room.
 */
export class OrchestratorService {
  /** projectId -> dispatch in flight. */
  private readonly locks = new Set<EntityId>();

  async dispatch(projectId: EntityId, input: DispatchInput): Promise<DispatchResult> {
    if (!input.content?.trim()) {
      throw new ValidationError('Message "content" is required');
    }
    if (this.locks.has(projectId)) {
      throw new AppError('A dispatch is already in flight for this room', 409);
    }

    this.locks.add(projectId);
    try {
      return await this.runDispatch(projectId, input);
    } finally {
      this.locks.delete(projectId);
    }
  }

  private async runDispatch(
    projectId: EntityId,
    input: DispatchInput,
  ): Promise<DispatchResult> {
    const workspace = projectService.getWorkspace(projectId);
    const roster = workspace.activeAgents;

    if (roster.length === 0) {
      throw new ValidationError(
        'Room has no active agents — assign a team before dispatching messages',
      );
    }

    // 1. Record the inbound message.
    const inboundRoom = projectService.pushRoomMessage(projectId, {
      senderId: input.senderId ?? 'human',
      senderType: input.senderType ?? 'human',
      content: input.content.trim(),
    });
    const inbound = inboundRoom.messageHistory[inboundRoom.messageHistory.length - 1];

    // 2. Decide who answers. Rotation is derived from the transcript, not
    //    from activeSpeakerId — that field is transient and gets cleared at
    //    the end of every dispatch, which would peg the rotation to roster[0].
    const speakers = this.selectSpeakers(
      roster,
      input.content,
      input.strategy ?? 'directed',
      this.lastAgentSpeaker(inboundRoom.messageHistory),
    ).slice(0, env.orchestration.maxTurnsPerDispatch);

    // 3. Give each speaker the floor, sequentially — the transcript each
    //    agent sees must include what the previous agent just said.
    const turns: TurnOutcome[] = [];
    for (const agent of speakers) {
      turns.push(await this.takeTurn(projectId, agent, roster));
    }

    projectService.setActiveSpeaker(projectId, null);

    return {
      projectId,
      inbound,
      turns,
      room: projectService.getRoom(projectId),
    };
  }

  /** Runs a single agent's turn and writes its reply into the room. */
  private async takeTurn(
    projectId: EntityId,
    agent: Agent,
    roster: Agent[],
  ): Promise<TurnOutcome> {
    projectService.setActiveSpeaker(projectId, agent.id);

    try {
      const room = projectService.getRoom(projectId);
      const history = room.messageHistory.slice(-env.orchestration.contextWindowMessages);
      const transcript = buildTranscript(agent, history, this.speakerNames(roster));

      if (transcript.length === 0) {
        throw new AppError('No usable conversation context for this turn', 422);
      }

      const runtime = runtimeRegistry.get(agent.provider);
      const result = await runtime.complete({
        systemPrompt: this.composeSystemPrompt(agent, roster),
        messages: transcript,
        modelName: agent.modelName,
        maxTokens: env.orchestration.defaultMaxTokens,
      });

      if (!result.content) {
        throw new AppError('Provider returned an empty response', 502);
      }

      const updated = projectService.pushRoomMessage(projectId, {
        senderId: agent.id,
        senderType: 'agent',
        content: result.content,
      });

      return {
        agentId: agent.id,
        agentName: agent.name,
        status: 'spoke',
        message: updated.messageHistory[updated.messageHistory.length - 1],
        error: null,
        usage: result.usage,
        latencyMs: result.latencyMs,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[Orchestrator] ${agent.name} turn failed: ${reason}`);

      return {
        agentId: agent.id,
        agentName: agent.name,
        status: 'failed',
        message: null,
        error: reason,
        usage: null,
        latencyMs: null,
      };
    }
  }

  /**
   * Wraps the agent's backstory with room awareness: who else is present
   * and how to behave in a shared channel. The persona stays the agent's
   * own; this only adds the stage directions.
   */
  private composeSystemPrompt(agent: Agent, roster: Agent[]): string {
    const others = roster
      .filter((a) => a.id !== agent.id)
      .map((a) => `- ${a.name} (${a.title})`)
      .join('\n');

    return [
      agent.backstory,
      '',
      '--- ROOM CONTEXT ---',
      `You are ${agent.name}, the ${agent.title}, in a shared working room.`,
      others ? `Other participants:\n${others}` : 'You are currently the only agent present.',
      'Messages are speaker-labelled. Reply only as yourself — never write another participant\'s lines.',
      'Be concise and concrete. Address teammates by name with @Name when you need their input.',
      'If nothing useful remains to add, say so briefly rather than padding.',
    ].join('\n');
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

  /** Most recent agent to speak in the room, for round-robin continuity. */
  private lastAgentSpeaker(history: RoomMessage[]): EntityId | null {
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i].senderType === 'agent') return history[i].senderId;
    }
    return null;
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
    names.set('human', 'Operator (Human)');
    return names;
  }
}

export const orchestratorService = new OrchestratorService();
