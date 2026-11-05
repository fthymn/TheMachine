import { NextFunction, Request, Response } from 'express';
import { AppError } from '../utils/app-error';
import { sendError } from '../utils/api-response';

/** 404 for unknown routes — keeps the JSON envelope consistent. */
export function notFoundHandler(req: Request, res: Response): void {
  sendError(res, `Route not found: ${req.method} ${req.originalUrl}`, 404);
}

/** Central error mapper: AppError -> its status code, anything else -> 500. */
export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  // Headers are already sent on a stream; writing an envelope now would
  // corrupt the SSE framing rather than deliver an error.
  if (res.headersSent) {
    console.error('[ErrorAfterHeaders]', err);
    res.end();
    return;
  }

  if (err instanceof AppError) {
    sendError(res, err.message, err.statusCode);
    return;
  }

  // An unexpected error's message may carry internals, so the client gets
  // a generic one and the detail goes to the log with the request id.
  console.error(
    JSON.stringify({
      at: new Date().toISOString(),
      level: 'error',
      requestId: (req as Request & { requestId?: string }).requestId ?? null,
      path: req.originalUrl,
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    }),
  );
  sendError(res, 'Internal server error', 500);
}
