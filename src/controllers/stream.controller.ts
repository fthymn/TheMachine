import { Request, Response } from 'express';
import { roomEvents, RoomEvent } from '../events/room-events';
import { projectService } from '../services/project.service';
import { sendError } from '../utils/api-response';

/** Idle connections through proxies and mobile networks get reaped; this keeps them open. */
const HEARTBEAT_MS = 15_000;

/**
 * StreamController — Server-Sent Events for a room.
 *
 * SSE rather than WebSockets: room output is one-directional (the
 * client posts messages over plain REST and only *reads* the stream),
 * and SSE survives proxies, reconnects on its own and needs no protocol
 * upgrade — which matters for a React Native client on a mobile
 * network. A WebSocket gateway can be added later against the same
 * event bus without touching the orchestrator.
 */
export class StreamController {
  /** GET /api/projects/:id/room/stream */
  async stream(req: Request, res: Response): Promise<void> {
    const projectId = req.params.id;

    // Validate before switching to SSE framing — once headers are sent
    // as an event stream, an error response can no longer be rendered.
    try {
      await projectService.getById(projectId);
    } catch {
      sendError(res, `Project not found: ${projectId}`, 404);
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Tells nginx and friends not to buffer, which would defeat streaming.
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    const write = (event: RoomEvent): void => {
      res.write(`event: ${event.type}\n`);
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    // Opening frame so the client knows the stream is live before any
    // room activity happens.
    write({ type: 'room.updated', projectId, meta: await projectService.getRoom(projectId) });

    const unsubscribe = roomEvents.subscribe(projectId, write);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);

    const cleanup = (): void => {
      clearInterval(heartbeat);
      unsubscribe();
    };
    req.on('close', cleanup);
    res.on('error', cleanup);
  }
}

export const streamController = new StreamController();
