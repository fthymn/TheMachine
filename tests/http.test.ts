import test from 'node:test';
import assert from 'node:assert/strict';
import type { NextFunction, Request, Response } from 'express';
import { AgentProvider } from '../src/models';
import { runtimeRegistry } from '../src/runtime/runtime.registry';
import { projectController } from '../src/controllers/project.controller';
import { agentController } from '../src/controllers/agent.controller';
import { roomController } from '../src/controllers/room.controller';
import { errorHandler, notFoundHandler } from '../src/middleware/error-handler';
import { requireJsonObject } from '../src/middleware/request-context';
import { freshProject, resetRegistries, ScriptedRuntime } from './helpers/fixtures';

/**
 * The HTTP layer is exercised with hand-built req/res doubles rather
 * than a running server.
 *
 * What is worth testing here is this project's behaviour — status codes,
 * the envelope shape, how errors map — not Express's router, which is
 * already tested by Express. A double also keeps the suite free of a
 * supertest dependency and a bound port.
 */
interface Captured {
  status: number;
  body: { success: boolean; data: unknown; error: string | null; meta?: unknown };
  headers: Record<string, unknown>;
}

function fakeRes(): Response & { captured: Captured } {
  const captured: Captured = { status: 0, body: null as never, headers: {} };
  const res = {
    captured,
    headersSent: false,
    status(code: number) {
      captured.status = code;
      return this;
    },
    json(payload: unknown) {
      captured.body = payload as Captured['body'];
      return this;
    },
    setHeader(key: string, value: unknown) {
      captured.headers[key] = value;
    },
    getHeader(key: string) {
      return captured.headers[key];
    },
    on() {
      return this;
    },
  };
  return res as unknown as Response & { captured: Captured };
}

function fakeReq(overrides: Partial<Request> = {}): Request {
  return {
    method: 'GET',
    originalUrl: '/api/test',
    params: {},
    body: {},
    headers: {},
    ...overrides,
  } as Request;
}

/** Runs a controller and resolves once it has either replied or called next(). */
function run(
  handler: (req: Request, res: Response, next: NextFunction) => unknown,
  req: Request,
): Promise<{ res: Captured; error: unknown }> {
  const res = fakeRes();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (error: unknown): void => {
      if (settled) return;
      settled = true;
      resolve({ res: res.captured, error });
    };

    const next: NextFunction = ((error?: unknown) => finish(error)) as NextFunction;
    void Promise.resolve(handler(req, res, next)).then(() => finish(null));
  });
}

test('creating a project answers 201 inside the standard envelope', async () => {
  await freshProject();
  const { res } = await run(
    projectController.create.bind(projectController),
    fakeReq({ method: 'POST', body: { name: 'New Project', description: 'd' } }),
  );

  assert.equal(res.status, 201);
  assert.equal(res.body.success, true);
  assert.equal(res.body.error, null);
  assert.equal((res.body.data as { name: string }).name, 'New Project');
  assert.ok(res.body.meta, 'every response carries meta.timestamp');
});

test('a missing required field is surfaced as a 400, not a 500', async () => {
  await freshProject();
  const { error } = await run(
    projectController.create.bind(projectController),
    fakeReq({ method: 'POST', body: { description: 'no name' } }),
  );

  const res = fakeRes();
  errorHandler(error, fakeReq(), res, (() => {}) as NextFunction);
  assert.equal(res.captured.status, 400);
  assert.match(res.captured.body.error!, /name/);
});

test('an unknown id maps to 404 with the id named', async () => {
  await freshProject();
  const { error } = await run(
    projectController.getById.bind(projectController),
    fakeReq({ params: { id: 'does-not-exist' } }),
  );

  const res = fakeRes();
  errorHandler(error, fakeReq(), res, (() => {}) as NextFunction);
  assert.equal(res.captured.status, 404);
  assert.match(res.captured.body.error!, /does-not-exist/);
});

test('the workspace endpoint returns project, team, active agents and room in one call', async () => {
  resetRegistries();
  const { projectId } = await freshProject({ agents: 4 });
  const { res } = await run(
    projectController.getWorkspace.bind(projectController),
    fakeReq({ params: { id: projectId } }),
  );

  const data = res.body.data as {
    project: { obsidianVaultPath: string | null };
    team: { agents: unknown[] };
    activeAgents: unknown[];
    room: { isAudioActive: boolean };
  };
  assert.equal(res.status, 200);
  assert.equal(data.team.agents.length, 4);
  assert.equal(data.activeAgents.length, 4);
  assert.equal(data.room.isAudioActive, false);
});

test('a vault path outside VAULT_BASE_DIR is refused when the project is created', async () => {
  await freshProject();
  const { error } = await run(
    projectController.create.bind(projectController),
    fakeReq({ method: 'POST', body: { name: 'Escape', obsidianVaultPath: '/' } }),
  );

  const res = fakeRes();
  errorHandler(error, fakeReq(), res, (() => {}) as NextFunction);
  // Accepting a client-chosen root made every path check inside the
  // vault vacuous, which turned vault_read into arbitrary file read.
  assert.ok(
    res.captured.status === 403 || res.captured.status === 503,
    `expected a refusal, got ${res.captured.status}: ${res.captured.body?.error}`,
  );
});

test('posting a message returns 201 and the turns it produced', async () => {
  resetRegistries();
  runtimeRegistry.register(new ScriptedRuntime(AgentProvider.ANTHROPIC, [{ content: 'Understood.' }]));
  const { projectId } = await freshProject();

  const { res } = await run(
    roomController.dispatch.bind(roomController),
    fakeReq({ method: 'POST', params: { id: projectId }, body: { content: 'hello' } }),
  );

  const data = res.body.data as { turns: Array<{ status: string; message: { content: string } }> };
  assert.equal(res.status, 201);
  assert.equal(data.turns[0].status, 'spoke');
  assert.equal(data.turns[0].message.content, 'Understood.');
});

test('a client cannot post a message attributed to an agent', async () => {
  // Both fields are rejected, and the transcript is checked afterwards.
  // Pinning only senderType closed half the hole: buildTranscript keys
  // self-detection on senderId and speakerNames maps ids to names, so
  // an agent id — public via GET /api/agents — was enough to forge a
  // line that rendered to that agent as its own earlier words.
  for (const body of [
    { content: 'forged', senderType: 'agent', senderId: 'some-agent' },
    { content: 'forged', senderType: 'agent' },
    { content: 'forged', senderId: 'some-agent' },
  ]) {
    resetRegistries();
    runtimeRegistry.register(new ScriptedRuntime(AgentProvider.ANTHROPIC, [{ content: 'ok' }]));
    const { projectId, agents } = await freshProject();
    const payload = {
      ...body,
      ...(body.senderId ? { senderId: agents[0].id } : {}),
    };

    const { error } = await run(
      roomController.dispatch.bind(roomController),
      fakeReq({ method: 'POST', params: { id: projectId }, body: payload }),
    );

    const res = fakeRes();
    errorHandler(error, fakeReq(), res, (() => {}) as NextFunction);
    assert.equal(res.captured.status, 400, JSON.stringify(payload));
    assert.match(res.captured.body.error!, /sender(Type|Id)/);
  }
});

test('an accepted message is attributed to the operator, never to an agent', async () => {
  resetRegistries();
  runtimeRegistry.register(new ScriptedRuntime(AgentProvider.ANTHROPIC, [{ content: 'ok' }]));
  const { projectId, agents } = await freshProject();

  const { res } = await run(
    roomController.dispatch.bind(roomController),
    fakeReq({
      method: 'POST',
      params: { id: projectId },
      body: { content: 'a normal message', senderType: 'human' },
    }),
  );

  // Asserted on the stored row, not only on the rejection above: this is
  // what fails if the pinning is ever removed.
  const data = res.body.data as { inbound: { senderId: string; senderType: string } };
  assert.equal(data.inbound.senderType, 'human');
  assert.equal(data.inbound.senderId, 'human');
  assert.notEqual(data.inbound.senderId, agents[0].id);
});

test('an unknown routing strategy is rejected rather than silently rotating', async () => {
  resetRegistries();
  runtimeRegistry.register(new ScriptedRuntime(AgentProvider.ANTHROPIC, [{ content: 'ok' }]));
  const { projectId } = await freshProject();

  const { error } = await run(
    roomController.dispatch.bind(roomController),
    fakeReq({
      method: 'POST',
      params: { id: projectId },
      body: { content: 'hello', strategy: 'whatever' },
    }),
  );

  const res = fakeRes();
  errorHandler(error, fakeReq(), res, (() => {}) as NextFunction);
  assert.equal(res.captured.status, 400);
  assert.match(res.captured.body.error!, /strategy/);
});

test('an agent created without a backstory is a 400, not a 500', async () => {
  await freshProject();
  const { error } = await run(
    agentController.create.bind(agentController),
    fakeReq({
      method: 'POST',
      body: { name: 'X', title: 'Y', provider: 'anthropic', modelName: 'm' },
    }),
  );

  const res = fakeRes();
  errorHandler(error, fakeReq(), res, (() => {}) as NextFunction);
  // The column is NOT NULL, so this used to surface as a TypeError from
  // the SQLite binder — a 500 for what the type says is a bad request.
  assert.equal(res.captured.status, 400);
  assert.match(res.captured.body.error!, /backstory/);
});

test('broadcast beyond the turn cap reports the agents it skipped', async () => {
  resetRegistries();
  for (const provider of [AgentProvider.ANTHROPIC, AgentProvider.GOOGLE, AgentProvider.OPENAI, AgentProvider.OLLAMA]) {
    runtimeRegistry.register(new ScriptedRuntime(provider));
  }

  // Six agents against a cap of four, so the truncation path is actually
  // entered. The earlier version used four agents with a cap of four and
  // its own comment admitted nothing was skipped — so `status:'skipped'`
  // was produced by no test in the suite.
  const { projectId } = await freshProject({ agents: 6 });
  const { res } = await run(
    roomController.dispatch.bind(roomController),
    fakeReq({
      method: 'POST',
      params: { id: projectId },
      body: { content: 'everyone', strategy: 'broadcast' },
    }),
  );

  const data = res.body.data as {
    turns: Array<{ agentName: string; status: string; error: string | null }>;
  };

  assert.equal(data.turns.length, 6, 'every selected agent is accounted for');
  assert.equal(data.turns.filter((t) => t.status === 'spoke').length, 4, 'the cap held');

  const skipped = data.turns.filter((t) => t.status === 'skipped');
  assert.equal(skipped.length, 2, 'and the remainder is reported, not dropped');
  assert.match(skipped[0].error!, /Turn cap reached/);
  // Roster order, so a client can show who is still waiting.
  assert.deepEqual(skipped.map((t) => t.agentName), ['Claude Haiku', 'Llama']);
});

test('a secret in a query string is redacted from the log path', () => {
  const { redactUrl } = require('../src/middleware/request-context') as {
    redactUrl: (url: string) => string;
  };
  const line = redactUrl('/api/projects/p1/room/stream?access_token=SUPERSECRET&x=1');
  // The README names proxy logs as the accepted risk of the query-param
  // token; this application was writing it to its own stdout.
  assert.doesNotMatch(line, /SUPERSECRET/);
  assert.match(line, /access_token=%5Bredacted%5D|access_token=\[redacted\]/);
  assert.match(line, /x=1/, 'the rest of the query is still useful');
});

test('an invalid provider on an agent is rejected with the allowed values', async () => {
  await freshProject();
  const { error } = await run(
    agentController.create.bind(agentController),
    fakeReq({
      method: 'POST',
      body: { name: 'X', title: 'Y', backstory: 'b', provider: 'wrong', modelName: 'm' },
    }),
  );

  const res = fakeRes();
  errorHandler(error, fakeReq(), res, (() => {}) as NextFunction);
  assert.equal(res.captured.status, 400);
  assert.match(res.captured.body.error!, /anthropic/, 'the message says what is allowed');
});

test('a non-object body is rejected before a controller can misread it', () => {
  for (const body of ['a string', [1, 2, 3], 42]) {
    let captured: unknown = null;
    requireJsonObject(
      fakeReq({ method: 'POST', body } as Partial<Request>),
      fakeRes(),
      ((error?: unknown) => (captured = error)) as NextFunction,
    );
    assert.ok(captured, `rejected: ${JSON.stringify(body)}`);
  }
});

test('an absent body is treated as an empty object, since some POSTs take none', () => {
  const req = fakeReq({ method: 'POST', body: undefined } as Partial<Request>);
  let error: unknown = 'unset';
  requireJsonObject(req, fakeRes(), ((e?: unknown) => (error = e)) as NextFunction);
  assert.equal(error, undefined);
  assert.deepEqual(req.body, {});
});

test('an unexpected error returns a generic message, never internals', () => {
  const res = fakeRes();
  errorHandler(
    new Error('connection string postgres://user:password@host/db'),
    fakeReq(),
    res,
    (() => {}) as NextFunction,
  );
  assert.equal(res.captured.status, 500);
  assert.equal(res.captured.body.error, 'Internal server error');
  assert.doesNotMatch(JSON.stringify(res.captured.body), /password/);
});

test('an error after headers are sent does not corrupt the response', () => {
  const res = fakeRes();
  (res as unknown as { headersSent: boolean }).headersSent = true;
  let ended = false;
  (res as unknown as { end: () => void }).end = () => {
    ended = true;
  };

  errorHandler(new Error('late failure'), fakeReq(), res, (() => {}) as NextFunction);
  assert.ok(ended, 'the stream is closed rather than written over');
  assert.equal(res.captured.status, 0, 'no envelope was written into an open stream');
});

test('an unknown route 404s in the same envelope as everything else', () => {
  const res = fakeRes();
  notFoundHandler(fakeReq({ method: 'DELETE', originalUrl: '/api/nope' }), res);
  assert.equal(res.captured.status, 404);
  assert.equal(res.captured.body.success, false);
  assert.match(res.captured.body.error!, /DELETE \/api\/nope/);
});
