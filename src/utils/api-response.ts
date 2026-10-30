import { Response } from 'express';
import { ApiResponse } from '../models';

/** Sends a success envelope. Keeps every endpoint's JSON shape identical. */
export function sendSuccess<T>(res: Response, data: T, statusCode = 200): void {
  const body: ApiResponse<T> = {
    success: true,
    data,
    error: null,
    meta: { timestamp: new Date().toISOString() },
  };
  res.status(statusCode).json(body);
}

/** Sends an error envelope. Used by the global error middleware. */
export function sendError(res: Response, message: string, statusCode = 500): void {
  const body: ApiResponse<null> = {
    success: false,
    data: null,
    error: message,
    meta: { timestamp: new Date().toISOString() },
  };
  res.status(statusCode).json(body);
}
