import { v4 as uuid } from 'uuid';
import { store } from '../data/store';
import { Agent, CreateAgentDTO, UpdateAgentDTO, EntityId, AgentProvider } from '../models';
import { NotFoundError, ValidationError } from '../utils/app-error';

/**
 * AgentService — owns the lifecycle of AI team members.
 * Pure domain logic; no Express types leak in here.
 */
export class AgentService {
  create(dto: CreateAgentDTO): Agent {
    this.validateCreate(dto);

    const now = new Date().toISOString();
    const agent: Agent = {
      id: uuid(),
      name: dto.name.trim(),
      title: dto.title.trim(),
      backstory: dto.backstory,
      provider: dto.provider,
      modelName: dto.modelName,
      isActive: dto.isActive ?? true,
      createdAt: now,
      updatedAt: now,
    };

    store.agents.set(agent.id, agent);
    return agent;
  }

  getById(id: EntityId): Agent {
    const agent = store.agents.get(id);
    if (!agent) throw new NotFoundError('Agent', id);
    return agent;
  }

  getAll(): Agent[] {
    return [...store.agents.values()];
  }

  getManyByIds(ids: EntityId[]): Agent[] {
    return ids.map((id) => this.getById(id));
  }

  update(id: EntityId, dto: UpdateAgentDTO): Agent {
    const existing = this.getById(id);
    const updated: Agent = {
      ...existing,
      ...dto,
      id: existing.id, // ids are immutable
      updatedAt: new Date().toISOString(),
    };
    store.agents.set(id, updated);
    return updated;
  }

  delete(id: EntityId): void {
    if (!store.agents.delete(id)) throw new NotFoundError('Agent', id);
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
