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

test('a wrong query token on the SSE route is still rejected', () => {
  const result = attempt(
    req({ path: '/api/projects/abc/room/stream', query: { access_token: 'nope' } }),
  )!;
  assert.equal(result.status, 401);
});

test('production refuses to boot without a token', () => {
  const previousEnv = process.env.NODE_ENV;
  const previousToken = process.env.API_TOKEN;

  try {
    // env is read at import time, so the module is reloaded under the
    // configuration being tested.
    delete process.env.API_TOKEN;
    process.env.NODE_ENV = 'production';
    const modulePath = require.resolve('../src/middleware/auth');
    const configPath = require.resolve('../src/config/env');
    delete require.cache[modulePath];
    delete require.cache[configPath];

    const reloaded = require('../src/middleware/auth');
    assert.throws(() => reloaded.assertAuthConfigured(), /refusing to start an unauthenticated API/);
  } finally {
    process.env.NODE_ENV = previousEnv;
    process.env.API_TOKEN = previousToken;
    delete require.cache[require.resolve('../src/middleware/auth')];
    delete require.cache[require.resolve('../src/config/env')];
  }
});

test('a configured token boots cleanly', () => {
  assert.doesNotThrow(() => assertAuthConfigured());
});
