/**
 * The API surface this UI uses.
 *
 * Deliberately a thin, hand-written module rather than the compiled
 * `src/client`: that client is emitted as CommonJS for Node and React
 * Native, so a browser cannot import it, and shipping a second build
 * just for this page would mean a build step — which is the one thing
 * this UI is designed not to need.
 *
 * The duplication that creates is held in check by a test rather than by
 * discipline: `tests/web.test.ts` asserts that every path named here
 * exists in `src/contract/api.contract.ts`. Add a call with a typo and
 * the suite goes red.
 */

const TOKEN_KEY = 'the-machine.token';

export function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    // Private mode, blocked site data: the UI still works, the token
    // just does not survive a reload.
    return '';
  }
}

export function setToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* see getToken */
  }
}

/** Raised for a non-2xx response, carrying the status so callers can branch. */
export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function request(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: {
      Authorization: `Bearer ${getToken()}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  // The envelope is { success, data, error } on every JSON route, so one
  // place unwraps it and one place turns a failure into an exception.
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    throw new ApiError(response.status, `${method} ${path} returned no JSON`);
  }

  if (!response.ok || payload.success === false) {
    throw new ApiError(response.status, payload?.error || `${method} ${path} failed`);
  }
  return payload.data;
}

export const api = {
  health: () => request('GET', '/api/health'),
  runtimes: () => request('GET', '/api/runtimes'),
  agents: () => request('GET', '/api/agents'),
  projects: () => request('GET', '/api/projects'),
  createProject: (body) => request('POST', '/api/projects', body),
  workspace: (id) => request('GET', `/api/projects/${id}/workspace`),
  room: (id) => request('GET', `/api/projects/${id}/room`),
  assignTeam: (id, body) => request('POST', `/api/projects/${id}/team`, body),
  postMessage: (id, body) => request('POST', `/api/projects/${id}/room/messages`, body),
  speechStatus: () => request('GET', '/api/speech/status'),
};

/**
 * Opens the room's event stream.
 *
 * The token travels in the query string here, which is the one route
 * that accepts it that way: `EventSource` cannot set an Authorization
 * header. `src/middleware/auth.ts` allows it for this path only, and
 * `redactUrl` keeps it out of the logs.
 */
export function openStream(projectId, handlers) {
  // `access_token`, which is the name `src/middleware/auth.ts` accepts,
  // and only on this path.
  const url =
    `/api/projects/${projectId}/room/stream` +
    `?access_token=${encodeURIComponent(getToken())}`;
  const source = new EventSource(url);

  source.onmessage = (event) => {
    let frame;
    try {
      frame = JSON.parse(event.data);
    } catch {
      return; // a frame this UI cannot read is not a reason to tear down
    }
    handlers.onFrame?.(frame);
  };
  source.onerror = () => handlers.onError?.();

  return source;
}

/**
 * Fetches a clip's bytes and returns a blob URL an <audio> can play.
 *
 * NOT `src="/api/speech/<id>?token=..."`. An `<audio>` element cannot
 * send an Authorization header, and the obvious workaround — accepting
 * the token in the query string here as well — would widen an exemption
 * that `src/middleware/auth.ts` grants to exactly one route, for exactly
 * one reason (`EventSource` has the same limitation and no alternative).
 * A query token lands in proxy logs and browser history, so the
 * exemption is worth keeping to one route.
 *
 * The caller owns the returned URL and must revoke it; `revokeClip`
 * below is the other half.
 */
export async function fetchClip(url) {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  if (!response.ok) throw new ApiError(response.status, `clip ${url} failed`);
  return URL.createObjectURL(await response.blob());
}

export function revokeClip(objectUrl) {
  if (objectUrl) URL.revokeObjectURL(objectUrl);
}
