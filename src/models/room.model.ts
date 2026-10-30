import { EntityId, ISODateString } from './common.types';

/**
 * RoomMessage — a single utterance inside the live room.
 * `senderType` distinguishes human operators from agents so the
 * mobile client can render them differently.
 */
export interface RoomMessage {
  id: EntityId;
  senderId: EntityId;
  senderType: 'agent' | 'human' | 'system';
  content: string;
  timestamp: ISODateString;
}

/**
 * RoomState — live status of a project's shared voice/text room.
 * This is intentionally ephemeral state (not a BaseEntity): in a later
 * sprint it will be backed by LiveKit presence + a rolling buffer.
 */
export interface RoomState {
  projectId: EntityId;
  /** Agent currently "holding the mic"; null when the floor is open. */
  activeSpeakerId: EntityId | null;
  /** True while a LiveKit audio session is running. */
  isAudioActive: boolean;
  /** Rolling window of the most recent messages (capped, FIFO). */
  messageHistory: RoomMessage[];
  updatedAt: ISODateString;
}

/** How many messages the in-memory room buffer retains. */
export const ROOM_HISTORY_LIMIT = 50;
