import type {
  AccessToken,
  Agent,
  ApiResponse,
  AssignTeamRequest,
  AudioStatusPayload,
  CreateAgentRequest,
  CreateProjectRequest,
  DispatchResult,
  EntityId,
  HealthPayload,
  PostMessageRequest,
  Project,
  RoomEvent,
  RoomMeta,
  RoomState,
  RuntimeStatusPayload,
  SpeechClip,
  SpeechStatusPayload,
  TeamWithAgents,
  ToolStatusPayload,
  VoiceMessagePayload,
  VoiceMessageQuery,
  WorkspaceView,
} from '../contract/api.contract';

/**
 * machine.client.ts
 * ------------------------------------------------------------------
 * The client the React Native app imports instead of hand-writing fetch
 * calls against the contract.
 *
 * Zero dependencies, and nothing Node-specific: it uses `fetch`, which
 * React Native, browsers and Node 18+ all provide. The one capability
 * React Native does *not* ship is `EventSource`, so the streaming method
 * takes an EventSource factory from the caller rather than pretending
 * one exists — see `subscribeToRoom`.
 */

/** Thrown for any non-2xx response, carrying the server's own message. */
export class MachineApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly path: string,
  ) {
    super(message);
    this.name = 'MachineApiError';
  }
}

export interface MachineClientOptions {
  /** e.g. 'https://machine.internal' or 'http://10.0.2.2:3000' from an emulator. */
  baseUrl: string;
  /** The shared secret. Required unless the server runs with auth disabled. */
  token?: string;
  /** Per-request timeout. Defaults to 120s, since a dispatch waits on models. */
  timeoutMs?: number;
  /** Supply a custom fetch (tests, instrumentation, a proxy). */
  fetch?: typeof fetch;
}

/** The EventSource shape this client needs — a subset of the browser API. */
export interface EventSourceLike {
  addEventListener(type: string, listener: (event: { data: string }) => void): void;
  close(): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

export class MachineClient {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly timeoutMs: number;
  private readonly doFetch: typeof fetch;

  constructor(options: MachineClientOptions) {
    // A trailing slash would produce '//api/...' on every call.
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    // Bound so a host that checks the receiver (React Native's fetch does)
    // still works when the method is called off this object.
    const hostFetch = (globalThis as { fetch?: typeof fetch }).fetch;
    if (!options.fetch && !hostFetch) {
      throw new Error('No fetch implementation available — pass options.fetch');
    }
    this.doFetch = options.fetch ?? hostFetch!.bind(globalThis);
  }

  /* ---------------------------------------------------------------- */
  /* Status                                                            */
  /* ---------------------------------------------------------------- */

  health(): Promise<HealthPayload> {
    return this.request('GET', '/api/health');
  }

  runtimes(): Promise<RuntimeStatusPayload[]> {
    return this.request('GET', '/api/runtimes');
  }

  tools(): Promise<ToolStatusPayload> {
    return this.request('GET', '/api/tools');
  }

  audioStatus(): Promise<AudioStatusPayload> {
    return this.request('GET', '/api/audio/status');
  }

  speechStatus(): Promise<SpeechStatusPayload> {
    return this.request('GET', '/api/speech/status');
  }

  /* ---------------------------------------------------------------- */
  /* Agents and projects                                               */
  /* ---------------------------------------------------------------- */

  createAgent(body: CreateAgentRequest): Promise<Agent> {
    return this.request('POST', '/api/agents', body);
  }

  listAgents(): Promise<Agent[]> {
    return this.request('GET', '/api/agents');
  }

  getAgent(id: EntityId): Promise<Agent> {
    return this.request('GET', `/api/agents/${encodeURIComponent(id)}`);
  }

  createProject(body: CreateProjectRequest): Promise<Project> {
    return this.request('POST', '/api/projects', body);
  }

  listProjects(): Promise<Project[]> {
    return this.request('GET', '/api/projects');
  }

  getProject(id: EntityId): Promise<Project> {
    return this.request('GET', `/api/projects/${encodeURIComponent(id)}`);
  }

  assignTeam(projectId: EntityId, body: AssignTeamRequest): Promise<TeamWithAgents> {
    return this.request('POST', `/api/projects/${encodeURIComponent(projectId)}/team`, body);
  }

  /** The one call a mobile home screen needs. */
  getWorkspace(projectId: EntityId): Promise<WorkspaceView> {
    return this.request('GET', `/api/projects/${encodeURIComponent(projectId)}/workspace`);
  }

  /* ---------------------------------------------------------------- */
  /* The room                                                          */
  /* ---------------------------------------------------------------- */

  getRoom(projectId: EntityId): Promise<RoomState> {
    return this.request('GET', `/api/projects/${encodeURIComponent(projectId)}/room`);
  }

  postMessage(projectId: EntityId, body: PostMessageRequest): Promise<DispatchResult> {
    return this.request(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/room/messages`,
      body,
    );
  }

  setAudioActive(projectId: EntityId, isAudioActive: boolean): Promise<RoomMeta> {
    return this.request(
      'PATCH',
      `/api/projects/${encodeURIComponent(projectId)}/room/audio`,
      { isAudioActive },
    );
  }

  /**
   * Sends a recording. `audio` is the raw bytes; `contentType` is the
   * recording's own type, which the server uses to pick a decoder.
   */
  sendVoiceMessage(
    projectId: EntityId,
    audio: ArrayBuffer | Uint8Array,
    contentType: string,
    query: VoiceMessageQuery = {},
  ): Promise<VoiceMessagePayload> {
    const search = new URLSearchParams();
    if (query.strategy) search.set('strategy', query.strategy);
    if (query.language) search.set('language', query.language);
    if (query.transcribeOnly) search.set('transcribeOnly', query.transcribeOnly);

    const suffix = search.size > 0 ? `?${search.toString()}` : '';
    return this.request(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/room/voice${suffix}`,
      audio,
      contentType,
    );
  }

  /* ---------------------------------------------------------------- */
  /* Audio                                                             */
  /* ---------------------------------------------------------------- */

  issueAudioToken(
    projectId: EntityId,
    body: { role?: 'operator' | 'agent' | 'observer'; agentId?: EntityId } = {},
  ): Promise<AccessToken> {
    return this.request('POST', `/api/projects/${encodeURIComponent(projectId)}/audio/token`, body);
  }

  startAudioSession(projectId: EntityId): Promise<AccessToken> {
    return this.request('POST', `/api/projects/${encodeURIComponent(projectId)}/audio/start`);
  }

  stopAudioSession(
    projectId: EntityId,
  ): Promise<{ projectId: EntityId; isAudioActive: false }> {
    return this.request('POST', `/api/projects/${encodeURIComponent(projectId)}/audio/stop`);
  }

  synthesize(text: string, voice?: string): Promise<SpeechClip> {
    return this.request('POST', '/api/speech', { text, ...(voice ? { voice } : {}) });
  }

  /**
   * Absolute URL for a clip, ready to hand to an audio player.
   *
   * Clip urls arrive from the server as relative paths; a player needs
   * them absolute. No token is appended: clip ids are unguessable content
   * hashes, and putting the secret in a media URL would leak it into
   * every proxy log that touches it.
   */
  audioUrl(clipPath: string): string {
    return `${this.baseUrl}${clipPath}`;
  }

  /* ---------------------------------------------------------------- */
  /* Streaming                                                         */
  /* ---------------------------------------------------------------- */

  /**
   * Subscribes to a room's live events.
   *
   * The EventSource factory is a parameter because React Native has no
   * EventSource: in a browser pass `(url) => new EventSource(url)`, and
   * in React Native pass a polyfill's constructor. Taking it as an
   * argument keeps this client dependency-free and keeps the choice of
   * polyfill with the app that has to ship it.
   *
   * The token travels in the query string because EventSource cannot set
   * headers — the server accepts it there for this one route.
   *
   * Returns an unsubscribe function. Call it on unmount; an abandoned
   * stream holds a connection open on the server.
   */
  subscribeToRoom(
    projectId: EntityId,
    factory: EventSourceFactory,
    onEvent: (event: RoomEvent) => void,
    onError?: (error: Error) => void,
  ): () => void {
    const search = this.token ? `?access_token=${encodeURIComponent(this.token)}` : '';
    const url =
      `${this.baseUrl}/api/projects/${encodeURIComponent(projectId)}/room/stream${search}`;

    const source = factory(url);

    // Each event is dispatched under its own SSE event name, so a
    // listener per type is needed rather than one 'message' listener.
    const types: Array<RoomEvent['type']> = [
      'message.created',
      'turn.started',
      'turn.delta',
      'turn.completed',
      'turn.failed',
      'turn.speech',
      'tool.called',
      'tool.result',
      'room.snapshot',
      'room.updated',
      'dispatch.finished',
    ];

    for (const type of types) {
      source.addEventListener(type, (event: { data: string }) => {
        try {
          onEvent(JSON.parse(event.data) as RoomEvent);
        } catch (err) {
          // A malformed frame must not tear down a live subscription.
          onError?.(err instanceof Error ? err : new Error(String(err)));
        }
      });
    }

    source.addEventListener('error', () =>
      onError?.(new Error('Room stream connection error')),
    );

    return () => source.close();
  }

  /* ---------------------------------------------------------------- */
  /* Transport                                                         */
  /* ---------------------------------------------------------------- */

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    contentType = 'application/json',
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    const headers: Record<string, string> = {};
    if (this.token) headers.Authorization = `Bearer ${this.token}`;

    let payload: BodyInit | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = contentType;
      payload =
        contentType === 'application/json'
          ? JSON.stringify(body)
          : (body as unknown as BodyInit);
    }

    let response: Response;
    try {
      response = await this.doFetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(payload !== undefined ? { body: payload } : {}),
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new MachineApiError(`Request timed out after ${this.timeoutMs}ms`, 408, path);
      }
      throw new MachineApiError(
        err instanceof Error ? err.message : String(err),
        0,
        path,
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let envelope: ApiResponse<T> | null = null;
    try {
      envelope = text ? (JSON.parse(text) as ApiResponse<T>) : null;
    } catch {
      // A non-JSON body means something upstream answered, not the API.
      throw new MachineApiError(
        `Unexpected non-JSON response (${response.status})`,
        response.status,
        path,
      );
    }

    if (!response.ok || !envelope?.success) {
      throw new MachineApiError(
        envelope?.error ?? `Request failed with status ${response.status}`,
        response.status,
        path,
      );
    }

    return envelope.data as T;
  }
}
