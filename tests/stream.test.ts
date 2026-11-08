import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { streamController } from '../src/controllers/stream.controller';
import { roomEvents } from '../src/events/room-events';
import { projectService } from '../src/services/project.service';
import { freshProject } from './helpers/fixtures';

/**
 * The SSE endpoint had no test at all.
 *
 * Which is how an aborted connection came to leak an event-bus listener
 * and a 15-second interval per request, silently: writes to a destroyed
 * response are dropped without an error, and the bus's
 * setMaxListeners(0) suppressed the one warning that would have shown it.
 */

/** A response double that records frames and can be destroyed mid-flight. */
class FakeRes extends EventEmitter {
  statusCode = 0;
  headers: Record<string, unknown> = {};
  frames: string[] = [];
  destroyed = false;
  headersSent = false;
  /** Set false to simulate a full socket buffer. */
  writeReady = true;
  body = '';

  writeHead(status: number, headers: Record<string, unknown>): this {
    this.statusCode = status;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }
  write(chunk: string): boolean {
    if (this.destroyed) return false;
    this.frames.push(chunk);
    return this.writeReady;
  }
  end(chunk?: string): this {
    if (chunk) this.body += chunk;
    return this;
  }
  status(code: number): this {
    this.statusCode = code;
    return this;
  }
  json(payload: unknown): this {
    this.body = JSON.stringify(payload);
    return this;
  }
  setHeader(key: string, value: unknown): void {
    this.headers[key] = value;
  }
  getHeader(key: string): unknown {
    return this.headers[key];
  }
  flushHeaders(): void {}

  /** The events of the given type that were written. */
  eventsOfType(type: string): unknown[] {
    return this.frames
      .filter((f) => f.startsWith(`event: ${type}\n`))
      .map((f) => JSON.parse(f.slice(f.indexOf('data: ') + 6)));
  }
}

class FakeReq extends EventEmitter {
  destroyed = false;
  constructor(public params: Record<string, string>) {
    super();
  }
}

function open(projectId: string): { req: FakeReq; res: FakeRes; done: Promise<void> } {
  const req = new FakeReq({ id: projectId });
  const res = new FakeRes();
  const done = streamController.stream(
    req as unknown as Request,
    res as unknown as Response,
  );
  return { req, res, done };
}

test('the stream opens with a snapshot carrying the transcript', async () => {
  const { projectId } = await freshProject();
  await projectService.pushRoomMessage(projectId, {
    senderId: 'human', senderType: 'human', content: 'hello',
  });

  const { req, res, done } = open(projectId);
  await done;

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Content-Type'], 'text/event-stream');
  assert.equal(res.headers['X-Accel-Buffering'], 'no', 'nginx would otherwise buffer the stream');

  const snapshots = res.eventsOfType('room.snapshot') as Array<{ room: { messageHistory: unknown[] } }>;
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].room.messageHistory.length, 1, 'the snapshot is what a client reconciles against');

  req.emit('close');
});

test('an unknown project is refused as JSON, before the stream framing starts', async () => {
  await freshProject();
  const { res, done } = open('does-not-exist');
  await done;

  // Once the response is an event stream, an error envelope would
  // corrupt the framing — so validation has to happen first.
  assert.equal(res.statusCode, 404);
  assert.notEqual(res.headers['Content-Type'], 'text/event-stream');
  assert.match(res.body, /not found/);
});

test('room events reach a subscriber', async () => {
  const { projectId } = await freshProject();
  const { req, res, done } = open(projectId);
  await done;

  roomEvents.publish({
    type: 'turn.delta', projectId, agentId: 'a1', text: 'hello',
  });

  const deltas = res.eventsOfType('turn.delta') as Array<{ text: string }>;
  assert.equal(deltas[0].text, 'hello');
  req.emit('close');
});

test('closing the request unsubscribes and clears the heartbeat', async () => {
  const { projectId } = await freshProject();
  const before = roomEvents.listenerCount(projectId);

  const { req, res, done } = open(projectId);
  await done;
  assert.equal(roomEvents.listenerCount(projectId), before + 1);

  req.emit('close');
  assert.equal(roomEvents.listenerCount(projectId), before, 'the listener was released');

  // Nothing is written after cleanup.
  const framesAfter = res.frames.length;
  roomEvents.publish({ type: 'dispatch.finished', projectId });
  assert.equal(res.frames.length, framesAfter);
});

test('a client already gone when setup finishes is never subscribed', async () => {
  const { projectId } = await freshProject();
  const before = roomEvents.listenerCount(projectId);

  const req = new FakeReq({ id: projectId });
  const res = new FakeRes();
  const done = streamController.stream(
    req as unknown as Request,
    res as unknown as Response,
  );

  // A real socket is destroyed by the time 'close' has fired, so this is
  // the guard that covers the common case.
  req.emit('close');
  req.destroyed = true;
  res.destroyed = true;
  await done;

  assert.equal(roomEvents.listenerCount(projectId), before);
  assert.equal(res.statusCode, 0, 'the response was never committed');
});

test('a close that fires after subscription still cleans up', async () => {
  // The ordering claim itself, which the test above cannot make: this
  // one lets setup complete (so a listener and a heartbeat really
  // exist) and only then disconnects. With the handlers registered
  // after the snapshot await — the original bug — a close arriving in
  // that window left both behind for the life of the process.
  const { projectId } = await freshProject();
  const before = roomEvents.listenerCount(projectId);

  const req = new FakeReq({ id: projectId });
  const res = new FakeRes();
  await streamController.stream(req as unknown as Request, res as unknown as Response);

  assert.equal(roomEvents.listenerCount(projectId), before + 1, 'setup completed');
  assert.ok(res.frames.length > 0, 'and the snapshot was written');

  req.emit('close');
  assert.equal(roomEvents.listenerCount(projectId), before, 'the listener was released');

  // The heartbeat is gone too: a leaked interval kept writing to a dead
  // socket every 15 seconds, silently, because writes to a destroyed
  // response are dropped without an error.
  const framesAfter = res.frames.length;
  roomEvents.publish({ type: 'dispatch.finished', projectId });
  assert.equal(res.frames.length, framesAfter);
});

test('a backed-up socket accumulates only one drain listener', async () => {
  const { projectId } = await freshProject();
  const { req, res, done } = open(projectId);
  await done;

  res.writeReady = false;
  for (let i = 0; i < 40; i++) {
    roomEvents.publish({ type: 'dispatch.finished', projectId });
  }

  // One handler per stalled write meant Node's own leak warning fired
  // past ten, and cleanup removed none of them.
  assert.ok(
    res.listenerCount('drain') <= 1,
    `drain listeners: ${res.listenerCount('drain')}`,
  );

  req.emit('close');
});

test('a stalled consumer loses deltas but keeps messages', async () => {
  const { projectId } = await freshProject();
  const { req, res, done } = open(projectId);
  await done;

  // A suspended mobile app that has not yet sent FIN accumulates every
  // delta — one per token, per agent — in the socket buffer.
  res.writeReady = false;
  roomEvents.publish({ type: 'turn.delta', projectId, agentId: 'a1', text: 'first' });
  roomEvents.publish({ type: 'turn.delta', projectId, agentId: 'a1', text: 'dropped' });
  roomEvents.publish({ type: 'dispatch.finished', projectId });

  const deltas = res.eventsOfType('turn.delta');
  assert.equal(deltas.length, 1, 'deltas stop once the socket is backed up');
  assert.equal(
    res.eventsOfType('dispatch.finished').length,
    1,
    'a dropped message would leave the client transcript wrong, so those still go',
  );

  req.emit('close');
});

test('a throwing subscriber cannot break publishing for anyone else', async () => {
  const { projectId } = await freshProject();

  const received: string[] = [];
  const offBad = roomEvents.subscribe(projectId, () => {
    throw new Error('subscriber exploded');
  });
  const offGood = roomEvents.subscribe(projectId, (event) => received.push(event.type));

  // emit() is synchronous, so an exception here used to propagate into
  // the orchestrator — escaping a turn's try block, and inside
  // dispatch's finally it would have replaced the real result.
  assert.doesNotThrow(() =>
    roomEvents.publish({ type: 'dispatch.finished', projectId }),
  );
  assert.deepEqual(received, ['dispatch.finished']);

  offBad();
  offGood();
});

test('a project id that collides with an EventEmitter reserved name is safe', () => {
  // Project ids were used directly as event names, and emit('error')
  // with no listener throws — taking the process down.
  assert.doesNotThrow(() => {
    roomEvents.publish({ type: 'dispatch.finished', projectId: 'error' });
  });
  assert.equal(roomEvents.listenerCount('error'), 0);
});
