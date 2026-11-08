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
 * ## Why this fails closed by default
 *
 * The first version of this file disabled auth whenever API_TOKEN was
 * unset and only refused to boot when NODE_ENV was exactly the string
 * "production". A security review found the hole: NODE_ENV unset, or
 * "prod", "Production" or "staging" — all routine in containers — served
 * the entire API unauthenticated behind a single console warning.
 *
 * So the default is inverted. No token means no boot, anywhere, unless
 * the operator explicitly opts out with ALLOW_UNAUTHENTICATED=true. An
 * environment variable nobody set cannot open the door; only one
 * somebody deliberately wrote can.
 *
 * Three further details are not optional:
 *   1. Comparison is timing-safe. A plain `===` returns faster the
 *      earlier it finds a mismatched byte, which leaks the secret one
 *      character at a time to anyone willing to measure.
 *   2. A whitespace-only token is a configuration error, not "no auth".
 *      It is what a half-filled .env looks like.
 *   3. The SSE endpoint also accepts the token as a query parameter,
 *      because the browser EventSource API cannot set headers. That is a
 *      real weakening — query strings land in proxy logs — so it is
 *      confined to that one route, and this application redacts it from
 *      its own logs.
 */

/** Paths reachable without a token. Health is for infrastructure probes. */
const PUBLIC_PATHS = new Set(['/api/health']);

/** The one route that may carry the token in its query string. */
const STREAM_ROUTE = /^\/api\/projects\/[^/]+\/room\/stream$/;

/** Minimum length for a secret to be worth calling one. */
const MIN_TOKEN_LENGTH = 16;

/**
 * Called at boot, before anything binds a port. Throws rather than
 * letting an unauthenticated API start.
 */
export function assertAuthConfigured(): void {
  if (env.auth.token) {
    if (env.auth.token.length < MIN_TOKEN_LENGTH) {
      throw new AppError(
        `API_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters — ` +
          'generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
        500,
      );
    }
    console.log('[Auth] bearer token required on all routes except /api/health');
    return;
  }

  if (env.auth.rawToken && !env.auth.token) {
    // Present but whitespace: a half-filled .env, not a decision.
    throw new AppError('API_TOKEN is set but empty — remove it or give it a value', 500);
  }

  if (!env.auth.allowUnauthenticated) {
    throw new AppError(
      'API_TOKEN is not set. Refusing to start an unauthenticated API. ' +
        'Set API_TOKEN, or set ALLOW_UNAUTHENTICATED=true if this really is a ' +
        'local development server on a trusted network.',
      500,
    );
  }

  console.warn(
    '[Auth] ALLOW_UNAUTHENTICATED=true — every route is open. ' +
      'Anyone who can reach this port can read your vault and mint credentials.',
  );
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  // Reached only when the boot check above explicitly allowed it.
  if (!env.auth.token) {
    if (!env.auth.allowUnauthenticated) {
      return next(new AppError('Server is misconfigured: authentication unavailable', 500));
    }
    return next();
  }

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

  // Matched against the route's actual shape rather than by suffix:
  // endsWith('/room/stream') also accepted a query token on any path
  // ending that way, which is broader than the single route this
  // weakening is documented to cover.
  if (STREAM_ROUTE.test(req.path)) {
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
  return timingSafeEqual(fixedWidth(presented), fixedWidth(expected));
}

function fixedWidth(value: string): Buffer {
  // Digesting gives both sides a constant length, and comparing digests
  // is equivalent to comparing the values for this purpose.
  return createHash('sha256').update(value, 'utf-8').digest();
}
