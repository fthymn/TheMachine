import { AgentProvider } from '../models';
import { AppError } from '../utils/app-error';
import { IAgentRuntime } from './runtime.types';
import { AnthropicRuntime } from './adapters/anthropic.runtime';
import { OpenAIRuntime } from './adapters/openai.runtime';
import { GoogleRuntime } from './adapters/google.runtime';
import { OllamaRuntime } from './adapters/ollama.runtime';

/**
 * RuntimeRegistry
 * ------------------------------------------------------------------
 * Resolves an AgentProvider to its runtime. This is the only place in
 * the codebase that knows the full list of concrete adapters — the
 * orchestrator just asks for "the runtime for this agent".
 *
 * Registering is a public method so tests can inject fakes without
 * touching the network.
 */
class RuntimeRegistry {
  private readonly runtimes = new Map<AgentProvider, IAgentRuntime>();

  constructor() {
    this.register(new AnthropicRuntime());
    this.register(new OpenAIRuntime());
    this.register(new GoogleRuntime());
    this.register(new OllamaRuntime());
  }

  register(runtime: IAgentRuntime): void {
    this.runtimes.set(runtime.provider, runtime);
  }

  get(provider: AgentProvider): IAgentRuntime {
    const runtime = this.runtimes.get(provider);
    if (!runtime) {
      throw new AppError(`No runtime registered for provider "${provider}"`, 501);
    }
    return runtime;
  }

  /** Diagnostics for GET /api/runtimes — which providers are usable right now. */
  status(): Array<{ provider: AgentProvider; configured: boolean }> {
    return [...this.runtimes.values()].map((r) => ({
      provider: r.provider,
      configured: r.isConfigured(),
    }));
  }
}

export const runtimeRegistry = new RuntimeRegistry();
