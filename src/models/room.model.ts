import { EntityId, ISODateString } from './common.types';

/**
 * RoomMessage — a single utterance inside the live room.
 * `senderType` distinguishes human operators from agents so the
 * mobile client can render them differently.
 */
export interface RoomMessage {
  id: EntityId;
  projectId: EntityId;
  senderId: EntityId;
  senderType: 'agent' | 'human' | 'system';
  content: string;
  timestamp: ISODateString;
}

/**
 * RoomMeta — the durable, per-room row: presence and audio flags only.
 *
 * Messages deliberately live in their own collection rather than as an
 * embedded array. Appending to an embedded array means a read-modify-write
 * of the whole document on every utterance, and a transcript grows without
 * bound. As a separate table an append is one insert and "last N messages"
 * is an indexed query.
 */
export interface RoomMeta {
  projectId: EntityId;
  /** Agent currently "holding the mic"; null when the floor is open. */
  activeSpeakerId: EntityId | null;
  /**
   * Last agent *given* the floor — set whether or not its turn succeeded,
   * and never cleared. Round-robin reads this rather than the transcript:
   * an agent whose provider is down never writes a message, so a
   * history-derived rotation would hand it the floor forever.
   */
  lastSpeakerId: EntityId | null;
  /** True while a LiveKit audio session is running. */
  isAudioActive: boolean;
  updatedAt: ISODateString;
}

/**
 * RoomState — the composed read model returned by the API: room meta
 * plus a bounded window of recent messages. This is what the mobile
 * client renders.
 */
export interface RoomState extends RoomMeta {
  messageHistory: RoomMessage[];
}

/** How many recent messages the room read model exposes by default. */
export const ROOM_HISTORY_LIMIT = 50;
