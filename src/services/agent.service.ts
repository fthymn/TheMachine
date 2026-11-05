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
    this.validateCreate(dto);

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

  private validateCreate(dto: CreateAgentDTO): void {
    if (!dto.name?.trim()) throw new ValidationError('Agent "name" is required');
    if (!dto.title?.trim()) throw new ValidationError('Agent "title" is required');
    if (!dto.modelName?.trim()) throw new ValidationError('Agent "modelName" is required');
    if (!Object.values(AgentProvider).includes(dto.provider)) {
      throw new ValidationError(
        `Invalid provider "${dto.provider}". Allowed: ${Object.values(AgentProvider).join(', ')}`,
      );
    }
  }
}

export const agentService = new AgentService();
