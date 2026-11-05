import { env } from '../config/env';
import { EntityId } from '../models';
import { projectService } from '../services/project.service';
import { AppError, ValidationError } from '../utils/app-error';
import { signJwt } from './jwt';
import { AccessToken, IssueTokenInput, ParticipantRole, VideoGrant } from './livekit.types';

/**
 * LiveKitService — mints room credentials and ties the audio session to
 * room state.
 *
 * Scope boundary, deliberately drawn: this sprint produces the *ticket
 * to the room*. Speech synthesis is a separate problem from audio
 * transport, and conflating them would mean neither is finished. What
 * exists here is what a TTS pipeline or a mobile client needs in order
 * to connect at all.
 */
export class LiveKitService {
  isConfigured(): boolean {
    return Boolean(env.livekit.url && env.livekit.apiKey && env.livekit.apiSecret);
  }

  /** Room names are derived, never client-supplied — a client could otherwise join any room. */
  roomName(projectId: EntityId): string {
    return `${env.livekit.roomPrefix}${projectId}`;
  }

  async issueToken(input: IssueTokenInput): Promise<AccessToken> {
    if (!this.isConfigured()) {
      throw new AppError(
        'LiveKit is not configured — set LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET',
        503,
      );
    }

    const project = await projectService.getById(input.projectId);
    const room = this.roomName(project.id);
    const { identity, name } = await this.resolveIdentity(input);
    const grant = this.grantFor(input.role, room);

    const token = signJwt(
      {
        // LiveKit reads the API key from `iss` and the participant from `sub`.
        iss: env.livekit.apiKey,
        sub: identity,
        name,
        video: grant,
      },
      env.livekit.apiSecret,
      env.livekit.tokenTtlSeconds,
    );

    return {
      url: env.livekit.url,
      token,
      identity,
      name,
      room,
      expiresAt: new Date(Date.now() + env.livekit.tokenTtlSeconds * 1000).toISOString(),
      grant,
    };
  }

  /**
   * Starting a session flips the room's audio flag, so every REST and SSE
   * consumer sees the same truth. The flag lives in RoomMeta rather than
   * here because it is room state, not transport state — the mobile app
   * reads it from the workspace payload it already fetches.
   */
  async startSession(projectId: EntityId): Promise<AccessToken> {
    const token = await this.issueToken({ projectId, role: 'operator' });
    await projectService.setAudioActive(projectId, true);
    return token;
  }

  async endSession(projectId: EntityId): Promise<void> {
    await projectService.setAudioActive(projectId, false);
  }

  /**
   * Grants by role.
   *
   * Agents publish but do not subscribe. Four agents subscribing to each
   * other would be twelve audio streams nobody consumes — they already
   * receive each other's words as text in the transcript, which is both
   * cheaper and what they actually reason over. The operator subscribes
   * to everything; an observer only listens.
   */
  private grantFor(role: ParticipantRole, room: string): VideoGrant {
    const base = { room, roomJoin: true, canPublishData: true };

    switch (role) {
      case 'operator':
        // Creates the room on first join, so no separate provisioning call.
        return { ...base, canPublish: true, canSubscribe: true, roomCreate: true };
      case 'agent':
        return { ...base, canPublish: true, canSubscribe: false };
      case 'observer':
        return { ...base, canPublish: false, canSubscribe: true, canPublishData: false };
    }
  }

  /**
   * Identity must be unique per participant and stable across reconnects
   * — LiveKit evicts an existing participant when a second one joins with
   * the same identity, so deriving it from the agent/project id rather
   * than generating one avoids a reconnect kicking the original.
   */
  private async resolveIdentity(
    input: IssueTokenInput,
  ): Promise<{ identity: string; name: string }> {
    if (input.role !== 'agent') {
      return { identity: `${input.role}-${input.projectId}`, name: 'Operator' };
    }

    if (!input.agentId) {
      throw new ValidationError('"agentId" is required when role is "agent"');
    }

    const workspace = await projectService.getWorkspace(input.projectId);
    const agent = workspace.team?.agents.find((a) => a.id === input.agentId);
    if (!agent) {
      throw new ValidationError(
        `Agent ${input.agentId} is not on this project's team — it cannot join the room`,
      );
    }

    return { identity: `agent-${agent.id}`, name: `${agent.name} (${agent.title})` };
  }
}

export const livekitService = new LiveKitService();
