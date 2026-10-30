import { AgentProvider } from '../models';

/**
 * runtime.types.ts
 * ------------------------------------------------------------------
 * The provider-neutral vocabulary of The Machine.
 *
 * Nothing below mentions Anthropic, OpenAI, Google or Ollama. Adapters
 * translate these shapes into provider wire formats and back, so the
 * domain layer never learns that "system prompt" is a top-level field
 * for one vendor and a message role for another.
 */

export type RuntimeRole = 'user' | 'assistant';

/** One turn of conversation as the runtime sees it. */
export interface RuntimeMessage {
  role: RuntimeRole;
  content: string;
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
}

/** Normalized token accounting — null when a provider doesn't report it. */
export interface TokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
}

/** What every runtime returns, regardless of vendor. */
export interface CompletionResult {
  content: string;
  provider: AgentProvider;
  modelName: string;
  usage: TokenUsage;
  /** Vendor stop reason, normalized to a string or null. */
  finishReason: string | null;
  /** Wall-clock duration of the provider call, in milliseconds. */
  latencyMs: number;
}

/**
 * IAgentRuntime — the seam between the orchestrator and the outside world.
 *
 * Adding a fifth provider means writing one class against this interface;
 * no service, controller or model changes.
 */
export interface IAgentRuntime {
  readonly provider: AgentProvider;

  /** False when credentials/host are missing, so we can fail fast with a clear message. */
  isConfigured(): boolean;

  /** Single-shot completion. Streaming arrives in a later sprint as `stream()`. */
  complete(request: CompletionRequest): Promise<CompletionResult>;
}
