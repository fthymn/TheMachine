import { EntityId } from '../models';

/**
 * LiveKit video-grant claims. Named to match the wire format exactly,
 * because a misspelled grant fails open-ended at connect time with a
 * message that does not name the field.
 */
export interface VideoGrant {
  room: string;
  roomJoin: boolean;
  /** May publish audio/video into the room. */
  canPublish: boolean;
  /** May receive other participants' tracks. */
  canSubscribe: boolean;
  /** May send data-channel messages (used for transcript sync). */
  canPublishData: boolean;
  /** Creates the room on first join rather than requiring a prior API call. */
  roomCreate?: boolean;
}

/** What a client needs to join. The secret never leaves the server. */
export interface AccessToken {
  /** LiveKit server URL the client dials. */
  url: string;
  token: string;
  /** Participant identity encoded in the token — unique within the room. */
  identity: string;
  /** Human-readable label other participants see. */
  name: string;
  room: string;
  expiresAt: string;
  grant: VideoGrant;
}

/** Who is joining, which decides the grants they get. */
export type ParticipantRole = 'operator' | 'agent' | 'observer';

export interface IssueTokenInput {
  projectId: EntityId;
  role: ParticipantRole;
  /** Required for role 'agent'. */
  agentId?: EntityId;
}
