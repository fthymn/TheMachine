import { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { ValidationError } from '../utils/app-error';

/**
 * Structured request logging.
 *
 * One line per request, emitted on finish so it carries the status and
 * duration. JSON rather than prose because these lines are read by a log
 * aggregator far more often than by a person, and a request id is what
 * makes an agent turn traceable back to the call that started it.
 */
export function requestLogger(req: Request, res: Response, next: NextFunction): void {
  const requestId = (req.headers['x-request-id'] as string) || randomUUID();
  res.setHeader('X-Request-Id', requestId);
  (req as Request & { requestId: string }).requestId = requestId;

  const startedAt = Date.now();
  res.on('finish', () => {
    // SSE connections stay open for minutes; logging them on finish would
    // report a duration that measures how long someone watched a room.
    const isStream = res.getHeader('Content-Type') === 'text/event-stream';
    console.log(
      JSON.stringify({
        at: new Date().toISOString(),
        requestId,
        method: req.method,
        // originalUrl carries the query string, and the SSE route accepts
        // the bearer token there because EventSource cannot set headers.
        // Logging it put the shared secret in plaintext into this
        // application's own stdout — the README names *proxy* logs as the
        // accepted risk, and then the app did it itself.
        path: redactUrl(req.originalUrl),
        status: res.statusCode,
        ...(isStream ? { stream: true } : { durationMs: Date.now() - startedAt }),
      }),
    );
  });

  next();
}

/**
 * Guarantees a body is a plain object before any controller reads it.
 *
 * Validation of *contents* belongs in the services, where the domain
 * rules live, and ValidationError already maps to 400. What the services
 * cannot sensibly defend against is a body that is `null`, a string or an
 * array — `req.body.content` on an array is undefined, and the resulting
 * error names a field rather than the real problem. This is also why
 * there is no schema library here: the one gap was the shape of the
 * envelope, not the fields inside it.
 */
const REDACTED = '[redacted]';

/** Query parameters whose values must never reach a log. */
const SECRET_PARAMS = new Set(['access_token', 'token', 'api_key', 'apikey']);

/** Keeps the path and the shape of the query, drops secret values. */
export function redactUrl(url: string): string {
  // Called from the error handler before sendError, so a request
  // without originalUrl would have thrown there and collapsed the JSON
  // envelope guarantee into Express's default HTML error page.
  if (typeof url !== 'string') return '';

  const split = url.indexOf('?');
  if (split < 0) return url;

  const path = url.slice(0, split);
  const params = new URLSearchParams(url.slice(split + 1));
  for (const key of [...params.keys()]) {
    if (SECRET_PARAMS.has(key.toLowerCase())) params.set(key, REDACTED);
  }
  // Rebuilt by hand: URLSearchParams.toString() percent-encodes the
  // marker to %5Bredacted%5D, which cannot be grepped for.
  const query = [...params.entries()]
    .map(([key, value]) =>
      value === REDACTED ? `${key}=${REDACTED}` : `${encodeURIComponent(key)}=${encodeURIComponent(value)}`,
    )
    .join('&');
  return query ? `${path}?${query}` : path;
}

export function requireJsonObject(req: Request, _res: Response, next: NextFunction): void {
  if (req.method !== 'POST' && req.method !== 'PATCH' && req.method !== 'PUT') {
    return next();
  }

  // An absent body is fine: several POSTs take no parameters at all.
  if (req.body === undefined || req.body === null) {
    req.body = {};
    return next();
  }

  if (typeof req.body !== 'object' || Array.isArray(req.body)) {
    return next(new ValidationError('Request body must be a JSON object'));
  }

  next();
}
