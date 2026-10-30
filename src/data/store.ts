import { Agent, Project, RoomState, Team, EntityId } from '../models';

/**
 * InMemoryStore
 * ------------------------------------------------------------------
 * SPRINT 1 persistence: plain Maps in RAM.
 *
 * Design intent: services never touch these Maps directly in ad-hoc
 * ways — all access flows through this module. When we migrate to
 * PostgreSQL/MongoDB, we replace this file (or put a repository
 * implementation behind the same surface) and the service layer
 * stays untouched.
 */
class InMemoryStore {
  readonly projects = new Map<EntityId, Project>();
  readonly agents = new Map<EntityId, Agent>();
  readonly teams = new Map<EntityId, Team>();
  readonly rooms = new Map<EntityId, RoomState>(); // keyed by projectId

  /** Wipes everything — handy for tests. */
  clear(): void {
    this.projects.clear();
    this.agents.clear();
    this.teams.clear();
    this.rooms.clear();
  }
}

/** Singleton store shared across services. */
export const store = new InMemoryStore();
