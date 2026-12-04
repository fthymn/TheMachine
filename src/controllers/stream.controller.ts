import { Request, Response } from 'express';
import { env } from '../config/env';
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
 *
 * ## Ordering, and the leak it caused
 *
 * The first version read the room snapshot *after* `writeHead` and
 * registered its cleanup handlers after that await. A reliability review
 * traced the consequence: a client that disconnects during the await —
 * routine on a mobile network — has already emitted `close` by the time
 * the handler is attached, so cleanup never ran. Each aborted connection
 * leaked one event-bus listener and one 15-second interval for the life
 * of the process, silently, because writes to a destroyed response are
 * dropped without an error and `setMaxListeners(0)` suppresses the one
 * warning that would have surfaced it.
 *
 * So everything that can fail or await now happens before the response
 * is committed, and cleanup is registered before anything yields.
 */
export class StreamController {
  /** GET /api/projects/:id/room/stream */
  async stream(req: Request, res: Response): Promise<void> {
    const projectId = req.params.id;

    // Both of these can throw and both await, so they run while an error
    // can still be rendered as JSON — once the response is an event
    // stream, an error envelope would corrupt the framing.
    let snapshot: RoomEvent;
    try {
      await projectService.getById(projectId);
      snapshot = {
        type: 'room.snapshot',
        projectId,
        room: await projectService.getRoom(projectId),
      };
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 500;
      sendError(res, err instanceof Error ? err.message : 'Failed to open the room stream', status);
      return;
    }

    // The client may already be gone.
    if (res.destroyed || req.destroyed) return;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Tells nginx and friends not to buffer, which would defeat streaming.
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    // Registered before the first write, so a disconnect at any point
    // from here on is cleaned up.
    // Declared with `let` above cleanup rather than as consts below it:
    // cleanup closes over both, and a `const` declared afterwards is in
    // its temporal dead zone until initialised — one inserted statement
    // between the two would turn cleanup into a ReferenceError and skip
    // the teardown entirely.
    let unsubscribe: () => void = () => undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;

    let cleanedUp = false;
    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (heartbeat) clearInterval(heartbeat);
      unsubscribe();
    };

    // The teardown is declared ABOVE `write` on purpose.
    //
    // `write` calls `cleanup` when a subscriber overruns its buffer, and
    // a `const cleanup` declared below `write` would sit in its temporal
    // dead zone until initialised. It happens to be safe today, because
    // `write` is first called after the subscribe — but that is an
    // ordering accident, and the comment above already records what one
    // inserted statement did to the mirror of this.

    /**
     * Writes one frame, respecting backpressure.
     *
     * A suspended mobile app that has not yet sent FIN accumulates every
     * delta — one per token, per agent — in the socket's write buffer. So
     * a stalled consumer loses deltas rather than growing the heap;
     * everything else is still delivered, because a dropped
     * `message.created` would leave the client's transcript wrong.
     */
    let stalled = false;
    let awaitingDrain = false;
    let overflowed = false;
    const write = (event: RoomEvent): void => {
      if (res.destroyed || overflowed) return;
      if (stalled && event.type === 'turn.delta') return;

      // The bound the delta-dropping above does not provide.
      //
      // Dropping deltas keeps the token firehose in check, but every
      // other frame is delivered regardless — deliberately, since a
      // client that silently misses a `message.created` has a wrong
      // transcript. So those queue, and a consumer that never drains
      // (a suspended mobile app that has not sent FIN) queues them
      // without limit: 52.6MB on one subscriber, measured.
      //
      // Past the ceiling this subscriber is dropped rather than served
      // badly, because the first frame of a stream is a room snapshot
      // and a reconnect therefore resynchronises. Checked BEFORE the
      // write, so the overshoot is one frame rather than unbounded.
      if (res.writableLength > env.stream.maxBufferedBytes) {
        overflowed = true;
        console.warn(
          JSON.stringify({
            at: new Date().toISOString(),
            level: 'warn',
            event: 'stream.subscriber.overflow',
            projectId,
            buffered: res.writableLength,
            limit: env.stream.maxBufferedBytes,
          }),
        );
        cleanup();
        res.end();
        return;
      }

      const ready = res.write(
        `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      );
      stalled = !ready;

      // One listener, not one per stalled write. Without the guard a
      // backed-up socket accumulated a 'drain' handler per event —
      // past ten, Node warns about a leak — and cleanup removed none.
      if (!ready && !awaitingDrain) {
        awaitingDrain = true;
        res.once('drain', () => {
          awaitingDrain = false;
          stalled = false;
        });
      }
    };

    unsubscribe = roomEvents.subscribe(projectId, write);
    heartbeat = setInterval(() => {
      if (res.destroyed) return cleanup();
      res.write(': ping\n\n');
    }, HEARTBEAT_MS);

    req.on('close', cleanup);
    req.on('aborted', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    // Sent last so a subscriber is already attached: events published
    // between writeHead and subscribe would otherwise be lost, and the
    // snapshot is what a client reconciles against.
    write(snapshot);
  }
}

export const streamController = new StreamController();
