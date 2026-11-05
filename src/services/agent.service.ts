import { newId } from '../utils/id';
import { repos } from '../repositories';
import { Agent, CreateAgentDTO, UpdateAgentDTO, EntityId, AgentProvider } from '../models';
import { NotFoundError, ValidationError } from '../utils/app-error';

/**
 * AgentService — owns the lifecycle of AI team members.
 * Pure domain logic: no Express types, no storage engine knowledge.
 */
export class AgentService {
  async create(dto: CreateAgentDTO): Promise<Agent> {
    this.validate(dto, true);

    const now = new Date().toISOString();
    const agent: Agent = {
      id: newId(),
      name: dto.name.trim(),
      title: dto.title.trim(),
      backstory: dto.backstory,
      provider: dto.provider,
      modelName: dto.modelName,
      isActive: dto.isActive ?? true,
      createdAt: now,
      updatedAt: now,
    };

    return repos().agents.create(agent);
  }

  async getById(id: EntityId): Promise<Agent> {
    const agent = await repos().agents.findById(id);
    if (!agent) throw new NotFoundError('Agent', id);
    return agent;
  }

  async getAll(): Promise<Agent[]> {
    return repos().agents.findAll();
  }

  /**
   * Batch lookup. Fails loudly on unknown ids rather than silently
   * returning a short list — a half-assembled team is worse than an error.
   */
  async getManyByIds(ids: EntityId[]): Promise<Agent[]> {
    const found = await repos().agents.findByIds(ids);
    if (found.length !== ids.length) {
      const foundIds = new Set(found.map((a) => a.id));
      const missing = ids.filter((id) => !foundIds.has(id));
      throw new NotFoundError('Agent', missing.join(', '));
    }
    // Preserve caller-specified ordering — roster order drives turn-taking.
    const byId = new Map(found.map((a) => [a.id, a]));
    return ids.map((id) => byId.get(id)!);
  }

  async update(id: EntityId, dto: UpdateAgentDTO): Promise<Agent> {
    this.validate(dto, false);
    const existing = await this.getById(id);
    const updated: Agent = {
      ...existing,
      ...dto,
      id: existing.id, // ids are immutable
      updatedAt: new Date().toISOString(),
    };
    return repos().agents.update(id, updated);
  }

  async delete(id: EntityId): Promise<void> {
    const removed = await repos().agents.delete(id);
    if (!removed) throw new NotFoundError('Agent', id);
  }

  /**
   * Validates a create or a partial update.
   *
   * Called from both paths. Previously only `create` validated, so an
   * update could persist a provider no runtime is registered for, which
   * failed at dispatch time as a 501 three turns later.
   */
  private validate(dto: Partial<CreateAgentDTO>, requireAll: boolean): void {
    const required: Array<[keyof CreateAgentDTO, string]> = [
      ['name', 'name'],
      ['title', 'title'],
      ['modelName', 'modelName'],
      // backstory is the agent's system prompt and the column is NOT
      // NULL: omitting it used to surface as a 500 from the SQLite
      // binder rather than the 400 the type implies.
      ['backstory', 'backstory'],
    ];

    for (const [key, label] of required) {
      const value = dto[key];
      if (value === undefined) {
        if (requireAll) throw new ValidationError(`Agent "${label}" is required`);
        continue;
      }
      if (typeof value !== 'string' || !value.trim()) {
        throw new ValidationError(`Agent "${label}" must be a non-empty string`);
      }
    }

    if (dto.provider !== undefined || requireAll) {
      if (!Object.values(AgentProvider).includes(dto.provider as AgentProvider)) {
        throw new ValidationError(
          `Invalid provider "${dto.provider}". Allowed: ${Object.values(AgentProvider).join(', ')}`,
        );
      }
    }

    if (dto.isActive !== undefined && typeof dto.isActive !== 'boolean') {
      throw new ValidationError('Agent "isActive" must be a boolean');
    }
  }
}

export const agentService = new AgentService();
