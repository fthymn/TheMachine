import {
  Agent,
  EntityId,
  Project,
  RoomMessage,
  RoomMeta,
  Team,
} from '../models';

/**
 * repository.types.ts
 * ------------------------------------------------------------------
 * The persistence contract. Services depend on these interfaces and
 * nothing else; swapping the in-memory driver for PostgreSQL or MongoDB
 * means writing new classes against the same methods.
 *
 * Every method is async even where the in-memory driver answers
 * instantly. That is the whole point: if the interface were synchronous,
 * the first real database would force an async refactor through every
 * service, controller and test in the codebase.
 */

/** Shared CRUD surface for entity-backed collections. */
export interface IRepository<T> {
  findById(id: EntityId): Promise<T | null>;
  findAll(): Promise<T[]>;
  create(entity: T): Promise<T>;
  update(id: EntityId, entity: T): Promise<T>;
  delete(id: EntityId): Promise<boolean>;
}

export interface IAgentRepository extends IRepository<Agent> {
  /**
   * Batch lookup — one query instead of N round trips against a real DB.
   *
   * Returns the matching set, in no guaranteed order: SQL's `IN` yields
   * rowid order, and duplicates collapse. Callers that need the ids in
   * the order they asked for — roster order drives turn-taking — get
   * that from AgentService.getManyByIds, which is where the guarantee
   * belongs and where it is tested.
   */
  findByIds(ids: EntityId[]): Promise<Agent[]>;
}

export type IProjectRepository = IRepository<Project>;

export interface ITeamRepository extends IRepository<Team> {
  findByProjectId(projectId: EntityId): Promise<Team | null>;
  /**
   * Replaces a project's team atomically.
   *
   * Doing this as delete-then-create in the service left a window where
   * a failure in the create destroyed the old team while the project
   * still pointed at it: getTeam() returned null, activeAgents was
   * empty, and every subsequent dispatch failed with "no active agents".
   * One malformed request permanently disabled the project.
   */
  replaceForProject(team: Team): Promise<Team>;
}

/**
 * Rooms are not entity-backed CRUD: meta is keyed by projectId and
 * messages are append-only, so this repository has its own shape.
 */
export interface IRoomRepository {
  findMeta(projectId: EntityId): Promise<RoomMeta | null>;
  saveMeta(meta: RoomMeta): Promise<RoomMeta>;
  appendMessage(message: RoomMessage): Promise<RoomMessage>;
  /** Most recent `limit` messages, returned oldest-first for transcript use. */
  findRecentMessages(projectId: EntityId, limit: number): Promise<RoomMessage[]>;
  deleteRoom(projectId: EntityId): Promise<void>;
}

/** The full set of repositories handed to the service layer. */
export interface RepositoryContainer {
  agents: IAgentRepository;
  projects: IProjectRepository;
  teams: ITeamRepository;
  rooms: IRoomRepository;
}
