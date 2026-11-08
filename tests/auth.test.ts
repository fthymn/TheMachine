import test from 'node:test';
import assert from 'node:assert/strict';
import type { NextFunction, Request, Response } from 'express';

const TOKEN = 'sekret-token-abc123';
process.env.API_TOKEN = TOKEN;

/* eslint-disable @typescript-eslint/no-require-imports */
// Required after the env is set, because config reads it at import time.
const { requireAuth, assertAuthConfigured } = require('../src/middleware/auth');

function req(overrides: Partial<Request> = {}): Request {
  return {
    method: 'GET',
    path: '/api/projects',
    originalUrl: '/api/projects',
    headers: {},
    query: {},
    ...overrides,
  } as Request;
}

const res = {} as Response;

/** Returns the error the middleware passed to next(), or null if it allowed through. */
function attempt(request: Request): { status: number; message: string } | null {
  let captured: unknown = null;
  requireAuth(request, res, ((error?: unknown) => (captured = error)) as NextFunction);
  if (!captured) return null;
  const error = captured as { statusCode: number; message: string };
  return { status: error.statusCode, message: error.message };
}

test('a correct bearer token is allowed through', () => {
  assert.equal(attempt(req({ headers: { authorization: `Bearer ${TOKEN}` } })), null);
});

test('a missing token is 401, not 403 or 500', () => {
  const result = attempt(req())!;
  assert.equal(result.status, 401);
  assert.match(result.message, /Missing bearer token/);
});

test('a wrong token is rejected', () => {
  const result = attempt(req({ headers: { authorization: 'Bearer wrong-token' } }))!;
  assert.equal(result.status, 401);
  assert.match(result.message, /Invalid bearer token/);
});

test('a token of a different length is rejected without throwing', () => {
  // timingSafeEqual throws on length mismatch; digesting both sides first
  // is what keeps this a rejection rather than a 500.
  for (const value of ['x', TOKEN + 'extra', '']) {
    const result = attempt(req({ headers: { authorization: `Bearer ${value}` } }));
    assert.ok(result, `rejected: ${JSON.stringify(value)}`);
    assert.equal(result!.status, 401);
  }
});

test('a malformed Authorization header is rejected', () => {
  for (const header of [TOKEN, `Basic ${TOKEN}`, 'Bearer', 'Bearer   ']) {
    assert.ok(attempt(req({ headers: { authorization: header } })), `rejected: ${header}`);
  }
});

test('the health probe stays reachable without a token', () => {
  assert.equal(attempt(req({ path: '/api/health' })), null);
});

test('the SSE route accepts the token as a query parameter', () => {
  // EventSource cannot set headers, so this one route has no alternative.
  assert.equal(
    attempt(req({ path: '/api/projects/abc/room/stream', query: { access_token: TOKEN } })),
    null,
  );
});

test('the query parameter is confined to the SSE route', () => {
  const result = attempt(req({ path: '/api/projects', query: { access_token: TOKEN } }))!;
  assert.equal(result.status, 401, 'query tokens land in logs; they stay on the one route that needs them');
});

test('the query token is confined to the route shape, not a path suffix', () => {
  // endsWith('/room/stream') also accepted a token on any path ending
  // that way, which is broader than the one route this weakening covers.
  const result = attempt(
    req({ path: '/anything/room/stream', query: { access_token: TOKEN } }),
  )!;
  assert.equal(result.status, 401);

  assert.equal(
    attempt(req({ path: '/api/projects/abc-123/room/stream', query: { access_token: TOKEN } })),
    null,
    'the real route still works',
  );
});

test('a wrong query token on the SSE route is still rejected', () => {
  const result = attempt(
    req({ path: '/api/projects/abc/room/stream', query: { access_token: 'nope' } }),
  )!;
  assert.equal(result.status, 401);
});

/** Reloads the auth module under a given environment; env is read at import time. */
function withEnv<T>(overrides: Record<string, string | undefined>, body: (mod: {
  assertAuthConfigured: () => void;
  requireAuth: (req: Request, res: Response, next: NextFunction) => void;
}) => T): T {
  const previous: Record<string, string | undefined> = {};
  for (const key of Object.keys(overrides)) previous[key] = process.env[key];

  try {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete require.cache[require.resolve('../src/middleware/auth')];
    delete require.cache[require.resolve('../src/config/env')];
    return body(require('../src/middleware/auth'));
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete require.cache[require.resolve('../src/middleware/auth')];
    delete require.cache[require.resolve('../src/config/env')];
  }
}

test('an unset token refuses to boot whatever NODE_ENV says', () => {
  // The first version only refused when NODE_ENV was exactly
  // "production", so NODE_ENV unset, "prod", "Production" or "staging"
  // all served the API unauthenticated. An unset variable must never be
  // able to open the door.
  for (const nodeEnv of [undefined, 'production', 'prod', 'Production', 'staging', 'development']) {
    withEnv({ API_TOKEN: undefined, ALLOW_UNAUTHENTICATED: undefined, NODE_ENV: nodeEnv }, (mod) => {
      assert.throws(
        () => mod.assertAuthConfigured(),
        /Refusing to start an unauthenticated API/,
        `NODE_ENV=${String(nodeEnv)}`,
      );
    });
  }
});

test('opening the API requires an explicit opt-in', () => {
  withEnv({ API_TOKEN: undefined, ALLOW_UNAUTHENTICATED: 'true' }, (mod) => {
    assert.doesNotThrow(() => mod.assertAuthConfigured());
  });
});

test('a whitespace-only token is a configuration error, not "no auth"', () => {
  // What a half-filled .env looks like.
  withEnv({ API_TOKEN: '   ', ALLOW_UNAUTHENTICATED: undefined }, (mod) => {
    assert.throws(() => mod.assertAuthConfigured(), /set but empty/);
  });
});

test('a too-short token is refused rather than quietly accepted', () => {
  withEnv({ API_TOKEN: 'short', ALLOW_UNAUTHENTICATED: undefined }, (mod) => {
    assert.throws(() => mod.assertAuthConfigured(), /at least 16 characters/);
  });
});

test('with no token and no opt-in, requests are refused rather than allowed', () => {
  // Defence in depth: even if the boot check were somehow skipped, the
  // middleware must not wave requests through.
  withEnv({ API_TOKEN: undefined, ALLOW_UNAUTHENTICATED: undefined }, (mod) => {
    let captured: unknown = null;
    mod.requireAuth(req(), res, ((error?: unknown) => (captured = error)) as NextFunction);
    assert.ok(captured, 'the request was not allowed through');
    assert.equal((captured as { statusCode: number }).statusCode, 500);
  });
});

test('a configured token boots cleanly', () => {
  assert.doesNotThrow(() => assertAuthConfigured());
});
