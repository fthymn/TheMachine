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
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof AppError) {
    sendError(res, err.message, err.statusCode);
    return;
  }

  console.error('[UnhandledError]', err);
  sendError(res, 'Internal server error', 500);
}
