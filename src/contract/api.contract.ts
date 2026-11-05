/**
 * api.contract.ts
 * ------------------------------------------------------------------
 * The typed surface the React Native client consumes.
 *
 * Every type here is derived from the domain models rather than written
 * out by hand. A hand-maintained contract starts lying the first time a
 * model changes and nobody remembers to mirror it; derived types break
 * the build instead, which is the behaviour worth having.
 *
 * The mobile app copies this one file (or imports the package) and gets
 * request and response types for the whole API.
 */

import type {
  Agent,
  AgentProvider,
  ApiResponse,
  CreateAgentDTO,
  CreateProjectDTO,
  CreateTeamDTO,
  EntityId,
  Project,
  RoomMessage,
  RoomMeta,
  RoomState,
  TeamWithAgents,
} from '../models';
import type { DispatchInput } from '../services/orchestrator.service';
import type { AccessToken, ParticipantRole } from '../livekit/livekit.types';
import type { SpeechClip } from '../speech/speech.service';
import type { SpeechProviderName } from '../speech/speech.types';
import type { SttProviderName, TranscriptionResult } from '../speech/stt.types';
import type { RoomEvent } from '../events/room-events';
import type { DispatchResult, RoutingStrategy, TurnOutcome } from '../services/orchestrator.service';
import type { WorkspaceView } from '../services/project.service';

/**
 * Authentication: every request carries the shared secret as
 *   Authorization: Bearer <API_TOKEN>
 * except GET /api/health. The SSE route additionally accepts
 * `?access_token=` because EventSource cannot set headers.
 */
export const AUTH_HEADER = 'Authorization';
export const authHeader = (token: string): Record<string, string> => ({
  [AUTH_HEADER]: `Bearer ${token}`,
});

/* ------------------------------------------------------------------ */
/* Re-exported domain types                                            */
/* ------------------------------------------------------------------ */

export type {
  Agent,
  AgentProvider,
  ApiResponse,
  EntityId,
  Project,
  RoomMessage,
  RoomMeta,
  RoomState,
  TeamWithAgents,
  WorkspaceView,
  DispatchResult,
  TurnOutcome,
  RoutingStrategy,
  RoomEvent,
  AccessToken,
  ParticipantRole,
  SpeechClip,
  SpeechProviderName,
  SttProviderName,
  TranscriptionResult,
};

/* ------------------------------------------------------------------ */
/* Request bodies                                                      */
/* ------------------------------------------------------------------ */

/**
 * Aliases, not copies.
 *
 * These were hand-written structural duplicates of the DTOs — identical,
 * with nothing enforcing it, so adding a field to CreateAgentDTO broke
 * no build. That is exactly the failure this file's opening comment
 * claims it exists to prevent, so the claim is now true.
 */
export type CreateProjectRequest = CreateProjectDTO;
export type AssignTeamRequest = CreateTeamDTO;
export type CreateAgentRequest = CreateAgentDTO;
export type PostMessageRequest = DispatchInput;

export interface SetAudioRequest {
  isAudioActive: boolean;
}

export interface AudioTokenRequest {
  /** Defaults to 'operator'. */
  role?: ParticipantRole;
  /** Required when role is 'agent'. */
  agentId?: EntityId;
}

/* ------------------------------------------------------------------ */
/* Response payloads (the `data` field of ApiResponse)                 */
/* ------------------------------------------------------------------ */

export interface HealthPayload {
  status: string;
  service: string;
  version: string;
}

export interface RuntimeStatusPayload {
  provider: AgentProvider;
  configured: boolean;
}

export interface ToolStatusPayload {
  tools: Array<{ name: string; description: string }>;
  mcpServers: Array<{
    name: string;
    transport: string;
    connected: boolean;
    toolCount: number;
    error: string | null;
  }>;
}

export interface AudioStatusPayload {
  provider: 'livekit';
  configured: boolean;
}

export interface SpeechStatusPayload {
  enabled: boolean;
  configured: boolean;
  providers: Array<{ provider: SpeechProviderName; configured: boolean; voices: number }>;
  transcription: {
    enabled: boolean;
    configured: boolean;
    providers: Array<{ provider: SttProviderName; configured: boolean }>;
  };
}

/**
 * The voice endpoint takes raw audio bytes as the request body, with
 * Content-Type set to the recording's own type — not multipart and not
 * base64, which would inflate every upload by a third.
 */
export interface VoiceMessagePayload {
  transcription: TranscriptionResult;
  /** Null when ?transcribeOnly=true, so a client can confirm before the agents act. */
  dispatched: DispatchResult | null;
}

export interface VoiceMessageQuery {
  strategy?: RoutingStrategy;
  /** BCP-47 hint; omitted means auto-detect. */
  language?: string;
  /** 'true' returns the transcript without dispatching it. */
  transcribeOnly?: 'true' | 'false';
}

export interface SynthesizeRequest {
  text: string;
  /** Provider-specific voice id; defaults to the provider's first voice. */
  voice?: string;
}

/**
 * The envelope as a discriminated union.
 *
 * `ApiResponse<T>` types `data` as `T | null` independently of
 * `success`, so a client had to null-check `data` on every successful
 * response despite the contract guaranteeing it. Narrowing on `success`
 * now does the work.
 */
export type Result<T> =
  | { success: true; data: T; error: null; meta?: { timestamp: string } }
  | { success: false; data: null; error: string; meta?: { timestamp: string } };

/* ------------------------------------------------------------------ */
/* Endpoint map                                                        */
/* ------------------------------------------------------------------ */

/**
 * Every route, with its method, request body and response payload.
 *
 * Keyed by a literal path template so a client can build a typed fetch
 * wrapper: look up the key, get the body type and the payload type. The
 * `:id` segments stay as written rather than being generic, because a
 * concrete key is what makes the lookup checkable.
 */
export interface ApiEndpoints {
  'GET /api/health': { body: never; payload: HealthPayload };
  'GET /api/runtimes': { body: never; payload: RuntimeStatusPayload[] };
  'GET /api/tools': { body: never; payload: ToolStatusPayload };
  'GET /api/audio/status': { body: never; payload: AudioStatusPayload };
  'GET /api/speech/status': { body: never; payload: SpeechStatusPayload };
  'POST /api/speech': { body: SynthesizeRequest; payload: SpeechClip };
  'POST /api/projects/:id/room/voice': { body: ArrayBuffer; payload: VoiceMessagePayload };

  'POST /api/agents': { body: CreateAgentRequest; payload: Agent };
  'GET /api/agents': { body: never; payload: Agent[] };
  'GET /api/agents/:id': { body: never; payload: Agent };

  'POST /api/projects': { body: CreateProjectRequest; payload: Project };
  'GET /api/projects': { body: never; payload: Project[] };
  'GET /api/projects/:id': { body: never; payload: Project };
  'POST /api/projects/:id/team': { body: AssignTeamRequest; payload: TeamWithAgents };
  'GET /api/projects/:id/workspace': { body: never; payload: WorkspaceView };

  'GET /api/projects/:id/room': { body: never; payload: RoomState };
  'POST /api/projects/:id/room/messages': { body: PostMessageRequest; payload: DispatchResult };
  'PATCH /api/projects/:id/room/audio': { body: SetAudioRequest; payload: RoomMeta };

  'POST /api/projects/:id/audio/token': { body: AudioTokenRequest; payload: AccessToken };
  'POST /api/projects/:id/audio/start': { body: never; payload: AccessToken };
  'POST /api/projects/:id/audio/stop': {
    body: never;
    payload: { projectId: EntityId; isAudioActive: false };
  };
}

export type ApiRoute = keyof ApiEndpoints;
export type RequestBody<R extends ApiRoute> = ApiEndpoints[R]['body'];
export type ResponsePayload<R extends ApiRoute> = ApiEndpoints[R]['payload'];
/** The full envelope, narrowing `data` once `success` is checked. */
export type Envelope<R extends ApiRoute> = Result<ResponsePayload<R>>;

/**
 * The stream's opening frame is `room.snapshot` (carrying the
 * transcript); every later room event is `room.updated` (meta only).
 *
 * GET /api/speech/:clip returns raw audio bytes rather than an
 * envelope, so it has no entry above either: an audio element needs
 * bytes, and base64 in JSON would inflate every clip by a third.
 *
 * GET /api/projects/:id/room/stream is Server-Sent Events, not JSON, so
 * it has no entry above. Each frame's `data:` line is one RoomEvent, and
 * the SSE `event:` name is that event's `type`.
 */
export type StreamFrame = RoomEvent;
