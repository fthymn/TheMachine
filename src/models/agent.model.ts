import { BaseEntity, AgentProvider } from './common.types';

/**
 * Agent — an AI team member living inside The Machine.
 * `backstory` doubles as the agent's System Prompt at runtime.
 */
export interface Agent extends BaseEntity {
  name: string;
  /** Human-readable role, e.g. "Lead Developer", "QA Tester". */
  title: string;
  /** Persona / system prompt injected into the LLM call. */
  backstory: string;
  provider: AgentProvider;
  /** Provider-specific model identifier, e.g. "claude-sonnet-4-6", "llama3". */
  modelName: string;
  isActive: boolean;
}

/** Payload for creating an agent — server generates id & timestamps. */
export type CreateAgentDTO = Omit<Agent, 'id' | 'createdAt' | 'updatedAt'>;

/** Partial update payload. */
export type UpdateAgentDTO = Partial<CreateAgentDTO>;
