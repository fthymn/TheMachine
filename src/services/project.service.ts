import { newId } from '../utils/id';
import { repos } from '../repositories';
import {
  Project,
  CreateProjectDTO,
  UpdateProjectDTO,
  Team,
  TeamWithAgents,
  CreateTeamDTO,
  RoomState,
  RoomMeta,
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

  async create(dto: CreateProjectDTO): Promise<Project> {
    if (!dto.name?.trim()) throw new ValidationError('Project "name" is required');

    const now = new Date().toISOString();
    const project: Project = {
      id: newId(),
      name: dto.name.trim(),
      description: dto.description?.trim() ?? '',
      obsidianVaultPath: dto.obsidianVaultPath ?? null,
      teamId: null,
      createdAt: now,
      updatedAt: now,
    };

    const created = await repos().projects.create(project);
    await this.initRoom(created.id);
    return created;
  }

  async getById(id: EntityId): Promise<Project> {
    const project = await repos().projects.findById(id);
    if (!project) throw new NotFoundError('Project', id);
    return project;
  }

  async getAll(): Promise<Project[]> {
    return repos().projects.findAll();
  }

  async update(id: EntityId, dto: UpdateProjectDTO): Promise<Project> {
    const existing = await this.getById(id);
    const updated: Project = {
      ...existing,
      ...dto,
      id: existing.id,
      updatedAt: new Date().toISOString(),
    };
    return repos().projects.update(id, updated);
  }

  async delete(id: EntityId): Promise<void> {
    const project = await this.getById(id);
    if (project.teamId) await repos().teams.delete(project.teamId);
    await repos().rooms.deleteRoom(id);
    await repos().projects.delete(id);
  }

  // ------------------------------------------------------------------
  // Team assignment
  // ------------------------------------------------------------------

  /**
   * Assigns a team of existing agents to a project.
   * Replaces the previous team if one was already assigned.
   */
  async assignTeam(projectId: EntityId, dto: CreateTeamDTO): Promise<TeamWithAgents> {
    const project = await this.getById(projectId);

    if (!dto.agentIds?.length) {
      throw new ValidationError('"agentIds" must be a non-empty array');
    }
    // Fails fast with 404 if any id is unknown:
    const agents = await agentService.getManyByIds(dto.agentIds);

    // Replace existing team (idempotent re-assignment).
    if (project.teamId) await repos().teams.delete(project.teamId);

    const now = new Date().toISOString();
    const team: Team = {
      id: newId(),
      projectId,
      name: dto.name?.trim() || `${project.name} Team`,
      agentIds: dto.agentIds,
      createdAt: now,
      updatedAt: now,
    };

    await repos().teams.create(team);
    await repos().projects.update(projectId, {
      ...project,
      teamId: team.id,
      updatedAt: now,
    });

    return this.hydrateTeam(team, agents);
  }

  async getTeam(projectId: EntityId): Promise<TeamWithAgents | null> {
    const team = await repos().teams.findByProjectId(projectId);
    if (!team) return null;
    return this.hydrateTeam(team, await agentService.getManyByIds(team.agentIds));
  }

  // ------------------------------------------------------------------
  // Workspace (aggregated view for mobile)
  // ------------------------------------------------------------------

  async getWorkspace(projectId: EntityId): Promise<WorkspaceView> {
    const [project, team, room] = await Promise.all([
      this.getById(projectId),
      this.getTeam(projectId),
      this.getRoom(projectId),
    ]);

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

  /** Composes the room read model: meta + a bounded slice of the transcript. */
  async getRoom(projectId: EntityId, limit = ROOM_HISTORY_LIMIT): Promise<RoomState> {
    const meta = await this.ensureRoom(projectId);
    const messageHistory = await repos().rooms.findRecentMessages(projectId, limit);
    return { ...meta, messageHistory };
  }

  /** Appends a message to the room's durable log. */
  async pushRoomMessage(
    projectId: EntityId,
    message: Omit<RoomMessage, 'id' | 'timestamp' | 'projectId'>,
  ): Promise<RoomMessage> {
    await this.ensureRoom(projectId);
    return repos().rooms.appendMessage({
      ...message,
      id: newId(),
      projectId,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Marks which agent currently holds the floor (null = open floor).
   * Granting the floor also advances `lastSpeakerId`, which is what keeps
   * the rotation moving past an agent whose turn fails.
   */
  async setActiveSpeaker(projectId: EntityId, agentId: EntityId | null): Promise<RoomMeta> {
    const meta = await this.ensureRoom(projectId);
    return repos().rooms.saveMeta({
      ...meta,
      activeSpeakerId: agentId,
      lastSpeakerId: agentId ?? meta.lastSpeakerId ?? null,
      updatedAt: new Date().toISOString(),
    });
  }

  /** Toggles the audio session flag — LiveKit wires into this in a later sprint. */
  async setAudioActive(projectId: EntityId, isAudioActive: boolean): Promise<RoomMeta> {
    const meta = await this.ensureRoom(projectId);
    return repos().rooms.saveMeta({
      ...meta,
      isAudioActive,
      updatedAt: new Date().toISOString(),
    });
  }

  private async ensureRoom(projectId: EntityId): Promise<RoomMeta> {
    const meta = await repos().rooms.findMeta(projectId);
    if (!meta) return this.initRoom(projectId);
    // Tolerate snapshots written before lastSpeakerId existed.
    return { ...meta, lastSpeakerId: meta.lastSpeakerId ?? null };
  }

  private async initRoom(projectId: EntityId): Promise<RoomMeta> {
    return repos().rooms.saveMeta({
      projectId,
      activeSpeakerId: null,
      lastSpeakerId: null,
      isAudioActive: false,
      updatedAt: new Date().toISOString(),
    });
  }

  private hydrateTeam(team: Team, agents: Agent[]): TeamWithAgents {
    const { agentIds: _agentIds, ...rest } = team;
    return { ...rest, agents };
  }
}

export const projectService = new ProjectService();
