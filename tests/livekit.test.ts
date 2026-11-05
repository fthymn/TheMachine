import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { signJwt, decodeJwt } from '../src/livekit/jwt';

const SECRET = 'test-secret-value';

/** Recomputes the signature from scratch rather than trusting our signer. */
function verifyIndependently(token: string, secret: string): boolean {
  const [header, payload, signature] = token.split('.');
  const expected = createHmac('sha256', secret)
    .update(`${header}.${payload}`)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return signature === expected;
}

test('signJwt produces a token verifiable by an independent HMAC', () => {
  const token = signJwt({ iss: 'APIkey', sub: 'operator-1' }, SECRET, 3600);
  assert.equal(token.split('.').length, 3);
  assert.ok(verifyIndependently(token, SECRET));
  assert.ok(!verifyIndependently(token, 'wrong-secret'));
});

test('header is HS256 and expiry is set from the ttl', () => {
  const decoded = decodeJwt(signJwt({}, SECRET, 3600))!;
  assert.equal(decoded.header.alg, 'HS256');
  assert.equal(decoded.header.typ, 'JWT');
  assert.equal((decoded.payload.exp as number) - (decoded.payload.iat as number), 3600);
});

test('encoding is base64url, and survives non-ASCII payloads', () => {
  const token = signJwt({ name: 'Çağrı Öztürk ✓ ~~~???' }, SECRET, 60);
  assert.ok(!/[+/=]/.test(token), 'base64url uses no +, / or padding');
  assert.ok(verifyIndependently(token, SECRET));
  assert.equal(decodeJwt(token)!.payload.name, 'Çağrı Öztürk ✓ ~~~???');
});

test('signing without a secret is refused rather than producing a forgeable token', () => {
  assert.throws(() => signJwt({}, '', 60), /empty secret/);
});

test('decodeJwt returns null for malformed input instead of throwing', () => {
  assert.equal(decodeJwt('not-a-token'), null);
  assert.equal(decodeJwt('a.b'), null);
});
