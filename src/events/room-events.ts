import { EventEmitter } from 'events';
import { EntityId, RoomMessage, RoomMeta } from '../models';
import { TokenUsage, ToolCall } from '../runtime/runtime.types';

/**
 * Everything that happens inside a room, as it happens.
 *
 * This is the one channel between the orchestrator and anything watching
 * a room — the SSE endpoint today, a WebSocket gateway or the mobile app
 * tomorrow. Without it, a streaming endpoint would have to reach into
 * the orchestrator's turn loop, which couples the transport to the
 * conversation engine and makes a second transport impossible to add.
 */
export type RoomEvent =
  | { type: 'message.created'; projectId: EntityId; message: RoomMessage }
  | { type: 'turn.started'; projectId: EntityId; agentId: EntityId; agentName: string }
  | { type: 'turn.delta'; projectId: EntityId; agentId: EntityId; text: string }
  | {
      type: 'turn.completed';
      projectId: EntityId;
      agentId: EntityId;
      usage: TokenUsage;
      latencyMs: number;
    }
  | { type: 'turn.failed'; projectId: EntityId; agentId: EntityId; error: string }
  | {
      type: 'turn.speech';
      projectId: EntityId;
      agentId: EntityId;
      messageId: EntityId;
      /** API path the client fetches and plays. */
      url: string;
      voice: string;
      format: string;
    }
  | {
      type: 'tool.called';
      projectId: EntityId;
      agentId: EntityId;
      call: ToolCall;
    }
  | {
      type: 'tool.result';
      projectId: EntityId;
      agentId: EntityId;
      name: string;
      isError: boolean;
    }
  | { type: 'room.updated'; projectId: EntityId; meta: RoomMeta }
  | { type: 'dispatch.finished'; projectId: EntityId };

/**
 * RoomEventBus — in-process pub/sub, one channel per project.
 *
 * Deliberately not a message broker: a single Node process owns a room's
 * dispatch lock today, so cross-process fan-out would be solving a
 * problem we don't have. When the orchestrator is sharded, this class is
 * the seam where Redis pub/sub slots in, and nothing else changes.
 */
class RoomEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    // A room with many watchers is normal, not a leak.
    this.emitter.setMaxListeners(0);
  }

  publish(event: RoomEvent): void {
    this.emitter.emit(event.projectId, event);
  }

  /** Returns an unsubscribe function — callers must call it on disconnect. */
  subscribe(projectId: EntityId, listener: (event: RoomEvent) => void): () => void {
    this.emitter.on(projectId, listener);
    return () => this.emitter.off(projectId, listener);
  }

  listenerCount(projectId: EntityId): number {
    return this.emitter.listenerCount(projectId);
  }
}

export const roomEvents = new RoomEventBus();
