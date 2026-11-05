/**
 * AppError — domain-level error carrying an HTTP status code.
 * Services throw these; the global error middleware maps them to
 * the standard ApiResponse envelope.
 */
export class AppError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 500,
    /**
     * Detail for the log only, never for the response.
     *
     * A provider's error body can carry base URLs and upstream detail; a
     * client gets the message, an operator gets this.
     */
    public readonly context?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
    Error.captureStackTrace?.(this, this.constructor);
  }
}

export class NotFoundError extends AppError {
  constructor(resource: string, id?: string) {
    super(id ? `${resource} not found: ${id}` : `${resource} not found`, 404);
    this.name = 'NotFoundError';
  }
}

export class ValidationError extends AppError {
  constructor(message: string) {
    super(message, 400);
    this.name = 'ValidationError';
  }
}
