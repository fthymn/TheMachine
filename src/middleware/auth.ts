import { NextFunction, Request, Response } from 'express';
import { createHash, timingSafeEqual } from 'crypto';
import { env } from '../config/env';
import { AppError } from '../utils/app-error';

/**
 * auth.ts
 * ------------------------------------------------------------------
 * Shared-secret bearer authentication for the whole API.
 *
 * A shared secret rather than user accounts, sessions or OAuth: this
 * backend has one operator and a mobile client acting as that operator.
 * Inventing a user model to protect a single-tenant service would be
 * ceremony, and every route would still end up checking the same thing.
 * When multi-tenancy arrives, this middleware is where it goes.
 *
 * Three details are not optional:
 *   1. Comparison is timing-safe. A plain `===` returns faster the
 *      earlier it finds a mismatched byte, which leaks the secret one
 *      character at a time to anyone willing to measure.
 *   2. Production fails closed. An unset token disables auth, which is
 *      convenient in development and catastrophic in production, so
 *      NODE_ENV=production without a token refuses to boot rather than
 *      serving an open API.
 *   3. The SSE endpoint also accepts the token as a query parameter,
 *      because the browser EventSource API cannot set headers. That is a
 *      real weakening — query strings land in proxy and server logs —
 *      so it is confined to that one route.
 */

/** Paths reachable without a token. Health is for infrastructure probes. */
const PUBLIC_PATHS = new Set(['/api/health']);

/**
 * Called at boot. Throws rather than letting an unauthenticated API
 * start in production.
 */
export function assertAuthConfigured(): void {
  if (env.auth.token) {
    console.log('[Auth] bearer token required on all routes except /api/health');
    return;
  }

  if (env.nodeEnv === 'production') {
    throw new AppError(
      'API_TOKEN is required when NODE_ENV=production — refusing to start an unauthenticated API',
      500,
    );
  }

  console.warn(
    '[Auth] API_TOKEN is not set — authentication is DISABLED. ' +
      'Set API_TOKEN before exposing this server to a network.',
  );
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  if (!env.auth.token) return next(); // development only; see assertAuthConfigured
  if (PUBLIC_PATHS.has(req.path)) return next();

  const presented = extractToken(req);
  if (!presented) {
    return next(new AppError('Missing bearer token', 401));
  }
  if (!matches(presented, env.auth.token)) {
    return next(new AppError('Invalid bearer token', 401));
  }

  next();
}

/**
 * Header first. The query parameter is accepted only on the SSE route,
 * where EventSource leaves no alternative.
 */
function extractToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) {
    const value = header.slice(7).trim();
    if (value) return value;
  }

  if (req.path.endsWith('/room/stream')) {
    const query = req.query?.access_token;
    if (typeof query === 'string' && query) return query;
  }

  return null;
}

/**
 * Timing-safe equality.
 *
 * timingSafeEqual throws on length mismatch, which would itself leak the
 * secret's length, so both sides are hashed to a fixed width first.
 */
function matches(presented: string, expected: string): boolean {
  const a = fixedWidth(presented);
  const b = fixedWidth(expected);
  return timingSafeEqual(a, b);
}

function fixedWidth(value: string): Buffer {
  // Digesting gives both sides a constant length, and comparing digests
  // is equivalent to comparing the values for this purpose.
  return createHash('sha256').update(value, 'utf-8').digest();
}
