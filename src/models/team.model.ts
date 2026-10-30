import { BaseEntity, EntityId } from './common.types';
import { Agent } from './agent.model';

/**
 * Team — a group of agents assigned to a single project.
 * We store `agentIds` (normalized) instead of embedding full Agent
 * objects; this maps 1:1 to a join table in PostgreSQL or a ref array
 * in MongoDB. Hydrated views expose `agents` via TeamWithAgents.
 */
export interface Team extends BaseEntity {
  projectId: EntityId;
  name: string;
  agentIds: EntityId[];
}

/** Read model: team with fully hydrated agent objects. */
export interface TeamWithAgents extends Omit<Team, 'agentIds'> {
  agents: Agent[];
}

export interface CreateTeamDTO {
  name?: string;
  /** Existing agent ids to attach to the team. */
  agentIds: EntityId[];
}
