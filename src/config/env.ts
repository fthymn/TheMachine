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

function int(key: string, fallback: number): number {
  const raw = process.env[key];
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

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
      /** Local runtime needs no key — only a reachable host. */
      baseUrl: str('OLLAMA_BASE_URL', 'http://localhost:11434'),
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
    /** Per-request timeout for provider HTTP calls (ms). */
    requestTimeoutMs: int('PROVIDER_TIMEOUT_MS', 60_000),
    /** Default output cap per agent turn. */
    defaultMaxTokens: int('DEFAULT_MAX_TOKENS', 1024),
    /** Max tool round-trips inside a single agent turn before forcing an answer. */
    maxToolIterations: int('MAX_TOOL_ITERATIONS', 5),
  },

  /** API authentication. */
  auth: {
    /**
     * Shared secret every request must present as a bearer token.
     * Empty disables auth, which is refused when NODE_ENV=production.
     */
    token: str('API_TOKEN'),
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
    /** Which runtime compresses exchanges into durable notes. */
    summarizerProvider: str('MEMORY_SUMMARIZER_PROVIDER', 'ollama'),
    summarizerModel: str('MEMORY_SUMMARIZER_MODEL', 'llama3.2'),
    recallLimit: int('MEMORY_RECALL_LIMIT', 4),
    /** Below this similarity a "nearest" neighbour is just noise. */
    minScore: Number(str('MEMORY_MIN_SCORE', '0.35')),
    timeoutMs: int('MEMORY_TIMEOUT_MS', 15_000),
  },

  /** Model Context Protocol servers. */
  mcp: {
    /** JSON file using the same `mcpServers` shape other MCP hosts use. */
    configPath: str('MCP_CONFIG_PATH', './mcp.config.json'),
  },

  /** Tool execution limits. */
  tools: {
    /** A wedged tool must not hold the room's dispatch lock open. */
    timeoutMs: int('TOOL_TIMEOUT_MS', 30_000),
    /** Tool output is truncated so one file read can't consume the context window. */
    maxResultChars: int('TOOL_MAX_RESULT_CHARS', 8_000),
  },
} as const;
