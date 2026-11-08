import {
  Agent,
  EntityId,
  Project,
  RoomMessage,
  RoomMeta,
  Team,
} from '../../models';
import {
  IAgentRepository,
  IProjectRepository,
  IRoomRepository,
  ITeamRepository,
} from '../repository.types';
import { AppError, NotFoundError } from '../../utils/app-error';

/**
 * The raw dataset the in-memory driver operates on. Kept as a plain
 * object so a snapshot driver can serialize it wholesale.
 */
export interface MemoryDataset {
  /** Long-term vector memory records, persisted with everything else. */
  vectors: unknown[];
  agents: Map<EntityId, Agent>;
  projects: Map<EntityId, Project>;
  teams: Map<EntityId, Team>;
  roomMeta: Map<EntityId, RoomMeta>;
  /** projectId -> append-only message log. */
  messages: Map<EntityId, RoomMessage[]>;
}

export function emptyDataset(): MemoryDataset {
  return {
    agents: new Map(),
    projects: new Map(),
    teams: new Map(),
    roomMeta: new Map(),
    messages: new Map(),
    vectors: [],
  };
}

/** Notified after every mutation so a driver can persist the dataset. */
export type ChangeListener = () => void;



/**
 * Generic Map-backed CRUD. Returns clones on read so callers cannot
 * mutate stored state by accident — the in-memory driver's one real
 * hazard, and one a real database gives you for free.
 */
class MemoryRepository<T extends { id: EntityId }> {
  constructor(
    protected readonly items: Map<EntityId, T>,
    protected readonly onChange: ChangeListener,
  ) {}

  async findById(id: EntityId): Promise<T | null> {
    const found = this.items.get(id);
    return found ? clone(found) : null;
  }

  async findAll(): Promise<T[]> {
    return [...this.items.values()].map(clone);
  }

  async create(entity: T): Promise<T> {
    // Refuses an existing id, like a SQL INSERT on a primary key.
    // `set` silently overwrote, so creating with a colliding id
    // destroyed a row on this driver and raised a constraint violation
    // on the other — found by a parity test written to exercise a
    // rollback that the Map driver was never entering.
    if (this.items.has(entity.id)) {
      throw new AppError(`Already exists: ${entity.id}`, 409);
    }
    this.items.set(entity.id, clone(entity));
    this.onChange();
    return clone(entity);
  }

  async update(id: EntityId, entity: T): Promise<T> {
    // Refuses to create. The SQL driver's UPDATE matches no row and
    // changes nothing, so an upsert here made the two drivers disagree
    // about what updating a deleted entity means.
    // NotFoundError, matching the SQL driver: a plain Error mapped to a
    // 500 on one driver and a 404 on the other for the same condition.
    if (!this.items.has(id)) return Promise.reject(new NotFoundError('Entity', id));
    this.items.set(id, clone(entity));
    this.onChange();
    return clone(entity);
  }

  async delete(id: EntityId): Promise<boolean> {
    const removed = this.items.delete(id);
    if (removed) this.onChange();
    return removed;
  }
}

export class MemoryAgentRepository
  extends MemoryRepository<Agent>
  implements IAgentRepository
{
  async findByIds(ids: EntityId[]): Promise<Agent[]> {
    return ids
      .map((id) => this.items.get(id))
      .filter((a): a is Agent => a !== undefined)
      .map(clone);
  }
}

export class MemoryProjectRepository
  extends MemoryRepository<Project>
  implements IProjectRepository {}

export class MemoryTeamRepository
  extends MemoryRepository<Team>
  implements ITeamRepository
{
  async findByProjectId(projectId: EntityId): Promise<Team | null> {
    const found = [...this.items.values()].find((t) => t.projectId === projectId);
    return found ? clone(found) : null;
  }

  async replaceForProject(team: Team): Promise<Team> {
    // Rejected before anything is removed, so a colliding id leaves the
    // existing team in place — the same outcome as the SQL driver's
    // transaction rolling back.
    if (this.items.has(team.id)) {
      throw new AppError(`Already exists: ${team.id}`, 409);
    }

    // Insert first, then remove the others: a Map write cannot fail
    // halfway, but keeping the order identical to the SQL driver's keeps
    // the two observationally the same.
    this.items.set(team.id, clone(team));
    for (const [id, existing] of [...this.items.entries()]) {
      if (existing.projectId === team.projectId && id !== team.id) this.items.delete(id);
    }
    this.onChange();
    return clone(team);
  }
}

export class MemoryRoomRepository implements IRoomRepository {
  constructor(
    private readonly meta: Map<EntityId, RoomMeta>,
    private readonly messages: Map<EntityId, RoomMessage[]>,
    private readonly onChange: ChangeListener,
  ) {}

  async findMeta(projectId: EntityId): Promise<RoomMeta | null> {
    const found = this.meta.get(projectId);
    return found ? clone(found) : null;
  }

  async saveMeta(meta: RoomMeta): Promise<RoomMeta> {
    this.meta.set(meta.projectId, clone(meta));
    this.onChange();
    return clone(meta);
  }

  async appendMessage(message: RoomMessage): Promise<RoomMessage> {
    const log = this.messages.get(message.projectId) ?? [];
    log.push(clone(message));
    this.messages.set(message.projectId, log);
    this.onChange();
    return clone(message);
  }

  async findRecentMessages(projectId: EntityId, limit: number): Promise<RoomMessage[]> {
    // slice(-0) is slice(0) — the entire log. SQL's LIMIT 0 returns
    // none, so without this guard a window configured to zero loaded a
    // whole transcript on one driver and nothing on the other.
    if (limit <= 0) return [];
    const log = this.messages.get(projectId) ?? [];
    return log.slice(-limit).map(clone);
  }

  async deleteRoom(projectId: EntityId): Promise<void> {
    this.meta.delete(projectId);
    this.messages.delete(projectId);
    this.onChange();
  }
}

function clone<T>(value: T): T {
  return structuredClone(value);
}
