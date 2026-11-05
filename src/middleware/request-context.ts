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
        path: req.originalUrl,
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
