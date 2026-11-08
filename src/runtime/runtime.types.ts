import { AgentProvider } from '../models';

/**
 * runtime.types.ts
 * ------------------------------------------------------------------
 * The provider-neutral vocabulary of The Machine.
 *
 * Nothing below mentions Anthropic, OpenAI, Google or Ollama. Adapters
 * translate these shapes into provider wire formats and back, so the
 * domain layer never learns that "system prompt" is a top-level field
 * for one vendor and a message role for another, or that one vendor
 * returns tool arguments as a JSON string and another as an object.
 */

export type RuntimeRole = 'user' | 'assistant' | 'tool';

/* ------------------------------------------------------------------ */
/* Tools                                                               */
/* ------------------------------------------------------------------ */

/** A capability offered to the model, described with JSON Schema. */
export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema object describing the arguments. */
  parameters: Record<string, unknown>;
}

/** The model asking for a tool to be run. */
export interface ToolCall {
  /** Provider-issued id. Synthesized when a vendor doesn't supply one. */
  id: string;
  name: string;
  /** Always a parsed object here — string-encoded arguments are decoded by the adapter. */
  arguments: Record<string, unknown>;
}

/** The outcome of running a tool, fed back to the model. */
export interface ToolResult {
  callId: string;
  name: string;
  content: string;
  isError: boolean;
}

/* ------------------------------------------------------------------ */
/* Conversation                                                        */
/* ------------------------------------------------------------------ */

/**
 * One turn of conversation as the runtime sees it.
 *
 * An assistant turn may carry `toolCalls`; a `tool` turn carries exactly
 * one `toolResult`. Adapters are responsible for reshaping both into
 * whatever their vendor expects — a content block for one, a dedicated
 * message role for another.
 */
export interface RuntimeMessage {
  role: RuntimeRole;
  content: string;
  toolCalls?: ToolCall[];
  toolResult?: ToolResult;
}

/** What the orchestrator hands to a runtime. */
export interface CompletionRequest {
  /** The agent's persona/backstory. Adapters place it where the vendor expects. */
  systemPrompt: string;
  /** Conversation so far, oldest first. Must start with a 'user' turn. */
  messages: RuntimeMessage[];
  modelName: string;
  maxTokens: number;
  temperature?: number;
  /** Tools the model may call this turn. Omitted or empty = no tools. */
  tools?: ToolDefinition[];
  /**
   * Whether the model may call them.
   *
   * 'none' is not the same as omitting `tools`. Anthropic and Google
   * reject a request whose history still contains tool_use/tool_result
   * blocks when no tools are declared — so the iteration cap cannot work
   * by dropping `tools`; it has to declare them and forbid their use.
   */
  toolChoice?: 'auto' | 'none';
}

/** Normalized token accounting — null when a provider doesn't report it. */
export interface TokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
}

/** What every runtime returns, regardless of vendor. */
export interface CompletionResult {
  content: string;
  /** Non-empty when the model wants tools run before it can finish. */
  toolCalls: ToolCall[];
  provider: AgentProvider;
  modelName: string;
  usage: TokenUsage;
  /** Vendor stop reason, normalized to a string or null. */
  finishReason: string | null;
  /** Wall-clock duration of the provider call, in milliseconds. */
  latencyMs: number;
}

/* ------------------------------------------------------------------ */
/* Streaming                                                           */
/* ------------------------------------------------------------------ */

/**
 * Incremental output. `delta` events carry text as it is generated;
 * `done` carries the assembled result, so a consumer that only cares
 * about the final answer can ignore everything else.
 */
export type StreamEvent =
  | { type: 'delta'; text: string }
  | { type: 'done'; result: CompletionResult };

/**
 * IAgentRuntime — the seam between the orchestrator and the outside world.
 *
 * Adding a fifth provider means writing one class against this interface;
 * no service, controller or model changes.
 */
export interface IAgentRuntime {
  readonly provider: AgentProvider;

  /**
   * False when the provider has no way to declare tools and forbid
   * their use in the same request.
   *
   * The orchestrator's iteration cap needs one of the two: declare and
   * forbid, or drop. Ollama's API has no tool_choice, so claiming
   * support it does not have left a looping model free to keep
   * requesting tools on the round that was supposed to force an answer.
   */
  readonly supportsToolChoice: boolean;

  /** False when credentials/host are missing, so we can fail fast with a clear message. */
  isConfigured(): boolean;

  /** Single-shot completion. */
  complete(request: CompletionRequest): Promise<CompletionResult>;

  /**
   * Incremental completion. Implementations must always end with a `done`
   * event so callers can rely on getting a CompletionResult either way.
   */
  stream(request: CompletionRequest): AsyncIterable<StreamEvent>;
}
