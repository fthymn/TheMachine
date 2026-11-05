import express, { Application } from 'express';
import cors from 'cors';
import apiRoutes from './routes';
import { errorHandler, notFoundHandler } from './middleware/error-handler';
import { requestLogger, requireJsonObject } from './middleware/request-context';

/**
 * createApp — app factory kept separate from the HTTP listener so
 * integration tests (supertest) can import the app without binding
 * to a port.
 */
export function createApp(): Application {
  const app = express();

  app.use(cors()); // mobile / web clients from any origin (tighten in prod)
  app.use(express.json({ limit: '1mb' }));
  app.use(requestLogger);
  app.use(requireJsonObject);

  app.use('/api', apiRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
