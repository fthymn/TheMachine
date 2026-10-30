import { v4 as uuid } from 'uuid';
import { store } from '../data/store';
import {
  Project,
  CreateProjectDTO,
  UpdateProjectDTO,
  Team,
  TeamWithAgents,
  CreateTeamDTO,
  RoomState,
  ROOM_HISTORY_LIMIT,
  RoomMessage,
  EntityId,
  Agent,
} from '../models';
import { agentService } from './agent.service';
import { NotFoundError, ValidationError } from '../utils/app-error';

/**
 * WorkspaceView — the aggregated read model the mobile app fetches
 * with a single request (GET /api/projects/:id/workspace).
 */
export interface WorkspaceView {
  project: Project;
  team: TeamWithAgents | null;
  /** Only agents with isActive === true, ready to join the room. */
  activeAgents: Agent[];
  room: RoomState;
}

export class ProjectService {
  // ------------------------------------------------------------------
  // Project CRUD
  // ------------------------------------------------------------------

  create(dto: CreateProjectDTO): Project {
    if (!dto.name?.trim()) throw new ValidationError('Project "name" is required');

    const now = new Date().toISOString();
    const project: Project = {
      id: uuid(),
      name: dto.name.trim(),
      description: dto.description?.trim() ?? '',
      obsidianVaultPath: dto.obsidianVaultPath ?? null,
      teamId: null,
      createdAt: now,
      updatedAt: now,
    };

    store.projects.set(project.id, project);
    this.initRoom(project.id);
    return project;
  }

  getById(id: EntityId): Project {
    const project = store.projects.get(id);
    if (!project) throw new NotFoundError('Project', id);
    return project;
  }

  getAll(): Project[] {
    return [...store.projects.values()];
  }

  update(id: EntityId, dto: UpdateProjectDTO): Project {
    const existing = this.getById(id);
    const updated: Project = {
      ...existing,
      ...dto,
      id: existing.id,
      updatedAt: new Date().toISOString(),
    };
    store.projects.set(id, updated);
    return updated;
  }

  delete(id: EntityId): void {
    const project = this.getById(id);
    if (project.teamId) store.teams.delete(project.teamId);
    store.rooms.delete(id);
    store.projects.delete(id);
  }

  // ------------------------------------------------------------------
  // Team assignment
  // ------------------------------------------------------------------

  /**
   * Assigns a team of existing agents to a project.
   * Replaces the previous team if one was already assigned.
   */
  assignTeam(projectId: EntityId, dto: CreateTeamDTO): TeamWithAgents {
    const project = this.getById(projectId);

    if (!dto.agentIds?.length) {
      throw new ValidationError('"agentIds" must be a non-empty array');
    }
    // Fails fast with 404 if any id is unknown:
    const agents = agentService.getManyByIds(dto.agentIds);

    // Replace existing team (idempotent re-assignment).
    if (project.teamId) store.teams.delete(project.teamId);

    const now = new Date().toISOString();
    const team: Team = {
      id: uuid(),
      projectId,
      name: dto.name?.trim() || `${project.name} Team`,
      agentIds: dto.agentIds,
      createdAt: now,
      updatedAt: now,
    };

    store.teams.set(team.id, team);
    store.projects.set(projectId, { ...project, teamId: team.id, updatedAt: now });

    return this.hydrateTeam(team, agents);
  }

  getTeam(projectId: EntityId): TeamWithAgents | null {
    const project = this.getById(projectId);
    if (!project.teamId) return null;

    const team = store.teams.get(project.teamId);
    if (!team) return null;

    return this.hydrateTeam(team, agentService.getManyByIds(team.agentIds));
  }

  // ------------------------------------------------------------------
  // Workspace (aggregated view for mobile)
  // ------------------------------------------------------------------

  getWorkspace(projectId: EntityId): WorkspaceView {
    const project = this.getById(projectId);
    const team = this.getTeam(projectId);
    const room = this.getRoom(projectId);

    return {
      project,
      team,
      activeAgents: team?.agents.filter((a) => a.isActive) ?? [],
      room,
    };
  }

  // ------------------------------------------------------------------
  // Room state
  // ------------------------------------------------------------------

  getRoom(projectId: EntityId): RoomState {
    return store.rooms.get(projectId) ?? this.initRoom(projectId);
  }

  /** Appends a message and enforces the rolling history window. */
  pushRoomMessage(projectId: EntityId, message: Omit<RoomMessage, 'id' | 'timestamp'>): RoomState {
    const room = this.getRoom(projectId);
    const entry: RoomMessage = {
      ...message,
      id: uuid(),
      timestamp: new Date().toISOString(),
    };

    const history = [...room.messageHistory, entry].slice(-ROOM_HISTORY_LIMIT);
    const updated: RoomState = {
      ...room,
      messageHistory: history,
      updatedAt: entry.timestamp,
    };
    store.rooms.set(projectId, updated);
    return updated;
  }

  /** Marks which agent currently holds the floor (null = open floor). */
  setActiveSpeaker(projectId: EntityId, agentId: EntityId | null): RoomState {
    const room = this.getRoom(projectId);
    const updated: RoomState = {
      ...room,
      activeSpeakerId: agentId,
      updatedAt: new Date().toISOString(),
    };
    store.rooms.set(projectId, updated);
    return updated;
  }

  /** Toggles the audio session flag — LiveKit wires into this in a later sprint. */
  setAudioActive(projectId: EntityId, isAudioActive: boolean): RoomState {
    const room = this.getRoom(projectId);
    const updated: RoomState = {
      ...room,
      isAudioActive,
      updatedAt: new Date().toISOString(),
    };
    store.rooms.set(projectId, updated);
    return updated;
  }

  private initRoom(projectId: EntityId): RoomState {
    const room: RoomState = {
      projectId,
      activeSpeakerId: null,
      isAudioActive: false,
      messageHistory: [],
      updatedAt: new Date().toISOString(),
    };
    store.rooms.set(projectId, room);
    return room;
  }

  private hydrateTeam(team: Team, agents: Agent[]): TeamWithAgents {
    const { agentIds: _agentIds, ...rest } = team;
    return { ...rest, agents };
  }
}

export const projectService = new ProjectService();
