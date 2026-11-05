import test from 'node:test';
import assert from 'node:assert/strict';
import { MachineApiError, MachineClient, EventSourceLike } from '../src/client/machine.client';

/** Records what the client sent and replies with whatever the test queued. */
function stubFetch(queue: Array<{ status?: number; body: unknown; raw?: string }>) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }> = [];

  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body,
    });
    const next = queue.shift() ?? { body: { success: true, data: null, error: null } };
    const text = next.raw ?? JSON.stringify(next.body);
    return {
      ok: (next.status ?? 200) < 400,
      status: next.status ?? 200,
      text: async () => text,
    } as Response;
  }) as unknown as typeof fetch;

  return { fn, calls };
}

const ok = (data: unknown) => ({ body: { success: true, data, error: null } });

test('the bearer token is attached to every request', async () => {
  const { fn, calls } = stubFetch([ok({ status: 'ok' })]);
  const client = new MachineClient({ baseUrl: 'http://host', token: 'secret', fetch: fn });

  await client.health();
  assert.equal(calls[0].headers.Authorization, 'Bearer secret');
});

test('a trailing slash in the base URL does not produce a double slash', async () => {
  const { fn, calls } = stubFetch([ok([])]);
  const client = new MachineClient({ baseUrl: 'http://host///', fetch: fn });

  await client.listProjects();
  assert.equal(calls[0].url, 'http://host/api/projects');
});

test('the envelope is unwrapped, so callers get data rather than a wrapper', async () => {
  const { fn } = stubFetch([ok({ id: 'p1', name: 'Project' })]);
  const client = new MachineClient({ baseUrl: 'http://host', fetch: fn });

  const project = await client.createProject({ name: 'Project' });
  assert.equal(project.name, 'Project', 'not { success, data, ... }');
});

test('a server error becomes a typed error carrying the server message and status', async () => {
  const { fn } = stubFetch([
    { status: 404, body: { success: false, data: null, error: 'Project not found: p9' } },
  ]);
  const client = new MachineClient({ baseUrl: 'http://host', fetch: fn });

  await assert.rejects(() => client.getProject('p9'), (err: unknown) => {
    assert.ok(err instanceof MachineApiError);
    const apiError = err as MachineApiError;
    assert.equal(apiError.status, 404);
    assert.match(apiError.message, /Project not found: p9/);
    assert.equal(apiError.path, '/api/projects/p9');
    return true;
  });
});

test('success:false with a 200 is still an error', async () => {
  // Defends against a proxy or future handler that answers 200 with a
  // failure envelope; the client must not hand back null as success.
  const { fn } = stubFetch([{ status: 200, body: { success: false, data: null, error: 'nope' } }]);
  const client = new MachineClient({ baseUrl: 'http://host', fetch: fn });

  await assert.rejects(() => client.listProjects(), /nope/);
});

test('a non-JSON body is reported as such rather than crashing the parser', async () => {
  const { fn } = stubFetch([{ status: 502, raw: '<html>gateway</html>', body: null }]);
  const client = new MachineClient({ baseUrl: 'http://host', fetch: fn });

  await assert.rejects(() => client.health(), /non-JSON response \(502\)/);
});

test('ids are URL-encoded, so an odd id cannot alter the path', async () => {
  const { fn, calls } = stubFetch([ok({})]);
  const client = new MachineClient({ baseUrl: 'http://host', fetch: fn });

  await client.getProject('a/../b?x=1');
  assert.equal(calls[0].url, 'http://host/api/projects/a%2F..%2Fb%3Fx%3D1');
});

test('voice uploads send raw bytes with the recording content type', async () => {
  const { fn, calls } = stubFetch([ok({ transcription: {}, dispatched: null })]);
  const client = new MachineClient({ baseUrl: 'http://host', fetch: fn });
  const audio = new Uint8Array([1, 2, 3]);

  await client.sendVoiceMessage('p1', audio, 'audio/m4a', {
    strategy: 'broadcast',
    transcribeOnly: 'true',
  });

  assert.equal(calls[0].headers['Content-Type'], 'audio/m4a', 'not application/json');
  assert.equal(calls[0].body, audio, 'bytes are passed through, not stringified');
  assert.match(calls[0].url, /strategy=broadcast/);
  assert.match(calls[0].url, /transcribeOnly=true/);
});

test('a clip path is turned into an absolute URL without appending the token', async () => {
  const { fn } = stubFetch([]);
  const client = new MachineClient({ baseUrl: 'http://host', token: 'secret', fetch: fn });

  const url = client.audioUrl('/api/speech/abc123.mp3');
  assert.equal(url, 'http://host/api/speech/abc123.mp3');
  assert.doesNotMatch(url, /secret/, 'a secret in a media URL leaks into every proxy log');
});

test('a timeout produces a typed error rather than an unhandled abort', async () => {
  // Honours the abort signal, as a real fetch does — a stub that ignores
  // it leaves a pending promise that hangs the whole suite.
  const hang = ((_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    })) as unknown as typeof fetch;

  const client = new MachineClient({ baseUrl: 'http://host', fetch: hang, timeoutMs: 50 });

  await assert.rejects(() => client.health(), (err: unknown) => {
    assert.ok(err instanceof MachineApiError);
    const apiError = err as MachineApiError;
    assert.equal(apiError.status, 408);
    assert.match(apiError.message, /timed out/);
    return true;
  });
});

test('the stream subscribes per event type and the token travels in the query', () => {
  const registered: string[] = [];
  let closed = false;
  let seenUrl = '';

  const factory = (url: string): EventSourceLike => {
    seenUrl = url;
    return {
      addEventListener: (type: string) => registered.push(type),
      close: () => {
        closed = true;
      },
    };
  };

  const client = new MachineClient({ baseUrl: 'http://host', token: 'secret' });
  const unsubscribe = client.subscribeToRoom('p1', factory, () => {});

  assert.match(seenUrl, /\/api\/projects\/p1\/room\/stream\?access_token=secret/);
  // EventSource dispatches under the SSE event name, so one 'message'
  // listener would receive nothing.
  for (const type of ['message.created', 'turn.delta', 'turn.speech', 'error']) {
    assert.ok(registered.includes(type), `missing listener: ${type}`);
  }

  unsubscribe();
  assert.ok(closed, 'an abandoned stream holds a server connection open');
});

test('a malformed frame is reported without tearing down the subscription', () => {
  const listeners = new Map<string, (event: { data: string }) => void>();
  const factory = (): EventSourceLike => ({
    addEventListener: (type, listener) => listeners.set(type, listener),
    close: () => {},
  });

  const received: unknown[] = [];
  const errors: Error[] = [];
  const client = new MachineClient({ baseUrl: 'http://host' });
  client.subscribeToRoom('p1', factory, (e) => received.push(e), (e) => errors.push(e));

  listeners.get('turn.delta')!({ data: 'not json' });
  assert.equal(errors.length, 1);
  assert.equal(received.length, 0);

  // Still live afterwards.
  listeners.get('turn.delta')!({ data: '{"type":"turn.delta","text":"hi"}' });
  assert.equal(received.length, 1);
});

test('a client with no token omits the header and the query parameter', async () => {
  const { fn, calls } = stubFetch([ok({})]);
  const client = new MachineClient({ baseUrl: 'http://host', fetch: fn });
  await client.health();
  assert.equal(calls[0].headers.Authorization, undefined);

  let seenUrl = '';
  client.subscribeToRoom('p1', (url) => {
    seenUrl = url;
    return { addEventListener: () => {}, close: () => {} };
  }, () => {});
  assert.doesNotMatch(seenUrl, /access_token/);
});
