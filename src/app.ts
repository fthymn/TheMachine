import path from 'node:path';
import express, { Application } from 'express';
import cors from 'cors';
import { env } from './config/env';
import apiRoutes from './routes';
import { errorHandler, notFoundHandler } from './middleware/error-handler';
import { requestLogger, requireJsonObject } from './middleware/request-context';
import { requireAuth } from './middleware/auth';

/**
 * createApp — app factory kept separate from the HTTP listener so
 * integration tests (supertest) can import the app without binding
 * to a port.
 */
export function createApp(): Application {
  const app = express();

  app.use(cors()); // mobile / web clients from any origin (tighten in prod)
  app.use(requestLogger);

  // The web UI, before authentication and deliberately so.
  //
  // The page itself has to be reachable by someone who has not
  // authenticated yet — that is where they type the token. It contains
  // no data: every byte it shows comes from `/api`, which stays behind
  // `requireAuth`. Serving it from the same origin also means the
  // browser needs no CORS exception and the SSE stream needs no
  // preflight.
  //
  // `index: false` and an explicit catch-all, so that a URL the UI
  // routes internally still returns the shell rather than a 404 from
  // `notFoundHandler`. The mount is skipped entirely when the folder is
  // unset, which keeps an API-only deployment API-only.
  if (env.http.webDir) {
    const webRoot = path.resolve(env.http.webDir);
    app.use(express.static(webRoot, { index: ['index.html'] }));
  }

  // Authentication before ANY body handling, parser included.
  //
  // The comment that used to sit here said "authentication before the
  // body guard: an unauthenticated caller should not learn whether its
  // payload was well-formed" — four lines BELOW `express.json`, which
  // parses the body first. That was accidentally true only while every
  // body-parser rejection was flattened to 500; the moment the error
  // handler learned to forward 413 and 400, the parser became an oracle
  // an unauthenticated caller could read: 401 for a well-formed body
  // under the limit, 400 with the parse error, 413 over it, and the
  // configured limit discoverable by bisection.
  //
  // Parsing after `requireAuth` also stops an unauthenticated request
  // buffering a megabyte per connection. Nothing above this line needs
  // the body: `requestLogger` reads the method, URL and headers, the
  // static mount reads the path, and `requireAuth` reads the
  // Authorization header and the stream route's query parameter.
  app.use(requireAuth);
  app.use(express.json({ limit: env.http.jsonMaxBytes }));
  app.use(requireJsonObject);

  app.use('/api', apiRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
