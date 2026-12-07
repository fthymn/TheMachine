/**
 * env.ts
 * ------------------------------------------------------------------
 * Single, typed access point for environment variables.
 * Nothing else in the codebase reads process.env directly — this keeps
 * configuration auditable and makes it trivial to swap in a secrets
 * manager later.
 */

function str(key: string, fallback = ''): string {
  return process.env[key]?.trim() || fallback;
}

/**
 * An integer setting, with an optional floor.
 *
 * `min` is opt-in rather than defaulting to 1, because some of these
 * settings legitimately accept 0 ("disable this") and a blanket floor
 * would silently turn that into 1. Where a floor is given, a value under
 * it is clamped and the clamp is logged — a setting that is quietly
 * ignored is worse than one that is refused, since the operator goes on
 * believing the number they wrote is in force.
 */
function int(key: string, fallback: number, min?: number): number {
  const raw = process.env[key];
  const parsed = raw ? Number(raw) : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  if (min !== undefined && parsed < min) {
    console.warn(`[Config] ${key}=${raw} is below the minimum ${min}; using ${min}`);
    return min;
  }
  return parsed;
}

import { AgentProvider } from '../models';

/** Narrows a free-form env value to a known option, falling back loudly. */
function pick<T extends readonly string[]>(
  value: string,
  allowed: T,
  fallback: T[number],
): T[number] {
  if ((allowed as readonly string[]).includes(value)) return value as T[number];
  if (value) {
    console.warn(`[Config] Unknown value "${value}" — using "${fallback}"`);
  }
  return fallback;
}

export const env = {
  port: int('PORT', 3000),
  /** How long shutdown may take before the process exits anyway. */
  shutdownGraceMs: int('SHUTDOWN_GRACE_MS', 15_000),
  nodeEnv: str('NODE_ENV', 'development'),

  /** Provider credentials. Empty string === provider not configured. */
  providers: {
    anthropic: {
      apiKey: str('ANTHROPIC_API_KEY'),
      baseUrl: str('ANTHROPIC_BASE_URL', 'https://api.anthropic.com'),
      apiVersion: str('ANTHROPIC_API_VERSION', '2023-06-01'),
    },
    openai: {
      apiKey: str('OPENAI_API_KEY'),
      baseUrl: str('OPENAI_BASE_URL', 'https://api.openai.com'),
    },
    google: {
      apiKey: str('GOOGLE_API_KEY'),
      baseUrl: str('GOOGLE_BASE_URL', 'https://generativelanguage.googleapis.com'),
    },
    elevenlabs: {
      apiKey: str('ELEVENLABS_API_KEY'),
      baseUrl: str('ELEVENLABS_BASE_URL', 'https://api.elevenlabs.io'),
    },
    ollama: {
      /**
       * Local runtime needs no key — only a reachable host.
       *
       * No default: with one, isConfigured() could never return false,
       * so GET /api/runtimes always reported ollama as usable and every
       * dispatch fired a doomed summarization at localhost. An operator
       * who runs Ollama sets this; one who does not gets an honest "not
       * configured".
       */
      baseUrl: str('OLLAMA_BASE_URL'),
    },
  },

  /** Persistence driver selection. */
  storage: {
    /**
     * 'sqlite' = real SQL database (default), 'file' = JSON snapshot,
     * 'memory' = volatile. All three implement the same interfaces.
     */
    driver: pick(str('STORAGE_DRIVER', 'sqlite'), ['sqlite', 'file', 'memory'] as const, 'sqlite'),
    snapshotPath: str('STORAGE_SNAPSHOT_PATH', './.data/the-machine.json'),
    sqlitePath: str('STORAGE_SQLITE_PATH', './.data/the-machine.db'),
  },

  /** Orchestration tuning. */
  orchestration: {
    /** Max agent replies produced by a single dispatch cycle (loop guard). */
    maxTurnsPerDispatch: int('MAX_TURNS_PER_DISPATCH', 4),
    /** How many past room messages get fed to an agent as context. */
    contextWindowMessages: int('CONTEXT_WINDOW_MESSAGES', 20),
    /**
     * Idle timeout for provider calls (ms): how long a request may make
     * no progress. Re-armed on every streamed chunk.
     */
    requestTimeoutMs: int('PROVIDER_TIMEOUT_MS', 60_000),
    /**
     * Absolute ceiling on one provider call (ms), so a stream that
     * trickles forever still ends. Without it the idle timeout alone can
     * be kept alive indefinitely by one byte at a time.
     */
    streamDeadlineMs: int('PROVIDER_STREAM_DEADLINE_MS', 10 * 60_000),
    /** Caps on untrusted provider output, so a malformed stream cannot exhaust the heap. */
    maxLineBytes: int('PROVIDER_MAX_LINE_BYTES', 1024 * 1024),
    maxResponseBytes: int('PROVIDER_MAX_RESPONSE_BYTES', 16 * 1024 * 1024),
    /** Default output cap per agent turn. */
    defaultMaxTokens: int('DEFAULT_MAX_TOKENS', 1024),
    /** Max tool round-trips inside a single agent turn before forcing an answer. */
    maxToolIterations: int('MAX_TOOL_ITERATIONS', 5),
  },

  /**
   * Obsidian vault access.
   *
   * A project's vault path arrives over the API, so it is confined to
   * this base directory. Unset means vault tools stay unavailable: the
   * alternative — trusting a client-supplied absolute path — is an
   * arbitrary-file-read primitive handed to a prompt-injected agent.
   */
  vault: {
    baseDir: str('VAULT_BASE_DIR'),
    /** Caps on model-chosen search arguments. */
    defaultHits: int('VAULT_DEFAULT_HITS', 20),
    maxHits: int('VAULT_MAX_HITS', 100),
    maxFiles: int('VAULT_MAX_FILES', 5_000),
    maxDepth: int('VAULT_MAX_DEPTH', 12),
    maxFileBytes: int('VAULT_MAX_FILE_BYTES', 2 * 1024 * 1024),
  },

  /**
   * Model identifiers for the seeded roster.
   *
   * Overridable because provider model names drift faster than this
   * codebase does, and a stale one is not a cosmetic problem: the agent
   * fails every turn with a 404 whose cause is not obvious from the room.
   * Correcting one should be an env change, never a code edit.
   */
  seedModels: {
    architect: str('SEED_MODEL_ARCHITECT', 'claude-opus-5'),
    leadDeveloper: str('SEED_MODEL_LEAD_DEV', 'claude-sonnet-5-5'),
    qa: str('SEED_MODEL_QA', 'gemini-2.5-pro'),
    productManager: str('SEED_MODEL_PM', 'gpt-5'),
  },

  /** API authentication. */
  auth: {
    /** Shared secret every request must present as a bearer token. */
    token: str('API_TOKEN'),
    /** Pre-trim value, so a whitespace-only token can be told from an absent one. */
    rawToken: process.env.API_TOKEN ?? '',
    /**
     * Explicit opt-out for a local development server. The server
     * refuses to boot without a token unless this is deliberately set —
     * an unset variable must never be able to open the API.
     */
    allowUnauthenticated: str('ALLOW_UNAUTHENTICATED') === 'true',
  },

  /** Text-to-speech. */
  speech: {
    enabled: str('SPEECH_ENABLED', 'true') !== 'false',
    /**
     * Default is openai because a room with a GPT agent already has that
     * key: speech then costs no new account, and the setup step that
     * never has to happen is worth more than a marginally better voice.
     */
    provider: pick(str('SPEECH_PROVIDER', 'openai'), ['openai', 'elevenlabs'] as const, 'openai'),
    model: str('SPEECH_MODEL', 'gpt-4o-mini-tts'),
    format: pick(str('SPEECH_FORMAT', 'mp3'), ['mp3', 'wav', 'opus'] as const, 'mp3'),
    /** Long turns are truncated rather than refused; the text is in the transcript. */
    maxChars: int('SPEECH_MAX_CHARS', 2_000),
    /**
     * Ceiling on the clip cache, in bytes. 0 disables eviction.
     *
     * Without this the directory grew for the life of the deployment —
     * one file per distinct utterance per voice, never removed by
     * anything. The floor is 0 rather than 1 because "no eviction" is a
     * legitimate choice for a deployment with a scheduled cleaner.
     */
    cacheMaxBytes: int('SPEECH_CACHE_MAX_BYTES', 512 * 1024 * 1024, 0),
    cacheDir: str('SPEECH_CACHE_DIR', './.data/speech'),
    timeoutMs: int('SPEECH_TIMEOUT_MS', 60_000),
  },

  /** Speech-to-text. */
  stt: {
    enabled: str('STT_ENABLED', 'true') !== 'false',
    provider: pick(
      str('STT_PROVIDER', 'openai'),
      ['openai', 'local-whisper'] as const,
      'openai',
    ),
    model: str('STT_MODEL', 'whisper-1'),
    /** A self-hosted OpenAI-compatible transcription server. */
    localBaseUrl: str('STT_LOCAL_BASE_URL'),
    localModel: str('STT_LOCAL_MODEL', 'whisper-1'),
    /** BCP-47 hint; empty means auto-detect. */
    language: str('STT_LANGUAGE'),
    /** Upload ceiling. Providers cap around 25MB, so this is not arbitrary. */
    maxBytes: int('STT_MAX_BYTES', 25 * 1024 * 1024),
    timeoutMs: int('STT_TIMEOUT_MS', 120_000),
  },

  /** LiveKit audio rooms. */
  livekit: {
    url: str('LIVEKIT_URL'),
    apiKey: str('LIVEKIT_API_KEY'),
    apiSecret: str('LIVEKIT_API_SECRET'),
    /** Room names are derived from the project id, never client-supplied. */
    roomPrefix: str('LIVEKIT_ROOM_PREFIX', 'machine-'),
    tokenTtlSeconds: int('LIVEKIT_TOKEN_TTL_SECONDS', 6 * 60 * 60),
  },

  /** Long-term vector memory. */
  memory: {
    enabled: str('MEMORY_ENABLED', 'true') !== 'false',
    /** Local embeddings keep a room's entire history off third-party servers. */
    embeddingModel: str('EMBEDDING_MODEL', 'nomic-embed-text'),
    /**
     * Which runtime compresses exchanges into durable notes.
     *
     * Validated rather than cast: an unchecked value meant a typo made
     * every summarization throw 501 into a catch that only logged, so
     * long-term memory silently recorded nothing.
     */
    summarizerProvider: pick(
      str('MEMORY_SUMMARIZER_PROVIDER', 'ollama'),
      ['anthropic', 'openai', 'google', 'ollama'] as const,
      'ollama',
    ) as AgentProvider,
    summarizerModel: str('MEMORY_SUMMARIZER_MODEL', 'llama3.2'),
    recallLimit: int('MEMORY_RECALL_LIMIT', 4),
    /** Below this cosine similarity a "nearest" neighbour is just noise. */
    minScore: Number(str('MEMORY_MIN_SCORE', '0.35')),
    /**
     * Threshold for the keyword fallback, whose score is
     * matched-terms-over-total — a different scale from cosine
     * similarity, so it needs its own floor. One matched term in three
     * is a weak but real signal; the cosine threshold applied here made
     * the fallback unreachable for ordinary sentences.
     */
    minKeywordScore: Number(str('MEMORY_MIN_KEYWORD_SCORE', '0.2')),
    timeoutMs: int('MEMORY_TIMEOUT_MS', 15_000),
  },

  /** Model Context Protocol servers. */
  http: {
    /**
     * Ceiling on a JSON request body, in bytes.
     *
     * A setting rather than a literal, because a bound written in two
     * places with one copy hardcoded has caused three separate defects
     * in this project: raising the setting moved nothing, since the
     * refusal came from express at the old number.
     */
    jsonMaxBytes: int('HTTP_JSON_MAX_BYTES', 1024 * 1024, 1),
    /**
     * Folder served as the web UI, or '' to serve none.
     *
     * The UI is static files with no build step, so the server is the
     * only thing that has to be running: `npm start` brings up the API
     * and the interface on one port.
     */
    webDir: str('HTTP_WEB_DIR', './web'),
  },
  stream: {
    /**
     * Ceiling on one SSE subscriber's unflushed write buffer, in bytes.
     *
     * Dropping `turn.delta` frames while the socket is stalled bounds the
     * token firehose, and that is the common case. It does not bound the
     * rest: `message.created`, `turn.completed`, `tool.result` and the
     * others are delivered regardless, because a client that misses one
     * has a transcript that is quietly wrong — a worse outcome than a
     * reconnect. So they queue, and a consumer that never drains queues
     * them without limit. Measured at 52.6MB on a single subscriber in
     * this project's earlier history.
     *
     * At this ceiling the subscriber is disconnected instead. It can
     * reconnect, and the stream's first frame is a room snapshot, so a
     * reconnect resynchronises by design.
     */
    maxBufferedBytes: int('STREAM_MAX_BUFFERED_BYTES', 8 * 1024 * 1024, 1),
  },
  mcp: {
    /** JSON file using the same `mcpServers` shape other MCP hosts use. */
    configPath: str('MCP_CONFIG_PATH', './mcp.config.json'),
    /**
     * Ceiling on un-newlined output from a server's stdout.
     *
     * A third-party MCP server decides how much it writes and whether it
     * ever writes a newline, so this is the heap bound on a hostile or
     * broken one. A setting rather than a literal, because every other
     * byte ceiling in this system is one.
     */
    maxLineBytes: int('MCP_MAX_LINE_BYTES', 1024 * 1024),
    /**
     * What one server may contribute to a prompt.
     *
     * **The people who can inject are not only the users.** A
     * third-party MCP server decides how many tools it advertises, how
     * long their names and descriptions are, how large their schemas are
     * and how much text a call returns — and every one of those reaches
     * the model verbatim, inside the prompt, as text the model is
     * disposed to trust. None of it was bounded on this side.
     *
     * These are ceilings on somebody else's output, so they are generous
     * enough not to break a reasonable server and firm enough that a
     * hostile one cannot crowd out the room: a tool list is a few dozen
     * entries, not a few thousand.
     */
    maxToolsPerServer: int('MCP_MAX_TOOLS_PER_SERVER', 64),
    maxDescriptionChars: int('MCP_MAX_DESCRIPTION_CHARS', 1024),
    maxToolNameChars: int('MCP_MAX_TOOL_NAME_CHARS', 64),
    maxSchemaBytes: int('MCP_MAX_SCHEMA_BYTES', 16 * 1024),
    maxResultChars: int('MCP_MAX_RESULT_CHARS', 8000),
  },

  /** Tool execution limits. */
  tools: {
    /** A wedged tool must not hold the room's dispatch lock open. */
    timeoutMs: int('TOOL_TIMEOUT_MS', 30_000),
    /** Tool output is truncated so one file read can't consume the context window. */
    maxResultChars: int('TOOL_MAX_RESULT_CHARS', 8_000),
  },
} as const;
