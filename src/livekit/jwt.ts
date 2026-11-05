import { createHmac } from 'crypto';

/**
 * jwt.ts
 * ------------------------------------------------------------------
 * Minimal HS256 JWT signing, written rather than pulled in.
 *
 * A LiveKit access token is a standard JWT: base64url header, base64url
 * claims, HMAC-SHA256 signature. Node's crypto does the only hard part.
 * The official SDK would bring a dependency tree for thirty lines of
 * code — the same trade already refused for the four model providers,
 * refused here for the same reason.
 *
 * Only signing is implemented. The server mints tokens; it never has to
 * verify one, because LiveKit is the party that verifies.
 */

/** base64url: base64 with URL-safe characters and no padding (RFC 7515). */
function base64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export interface JwtClaims {
  [claim: string]: unknown;
}

/**
 * Signs claims with HS256.
 *
 * `iat` and `exp` are set here rather than by callers: a token with no
 * expiry is a permanent credential, and leaving that to each caller is
 * how one eventually ships without it.
 */
export function signJwt(claims: JwtClaims, secret: string, ttlSeconds: number): string {
  if (!secret) throw new Error('Cannot sign a JWT with an empty secret');

  const issuedAt = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = { ...claims, iat: issuedAt, exp: issuedAt + ttlSeconds };

  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signature = base64url(createHmac('sha256', secret).update(signingInput).digest());

  return `${signingInput}.${signature}`;
}

/**
 * Decodes a token without verifying it. For diagnostics and tests only —
 * never for trusting a token's contents.
 */
export function decodeJwt(token: string): { header: JwtClaims; payload: JwtClaims } | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    return {
      header: JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf-8')),
      payload: JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8')),
    };
  } catch {
    return null;
  }
}
