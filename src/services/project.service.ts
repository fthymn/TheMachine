import { newId } from '../utils/id';
import { deleteProjectMemory, projectMemoryResidue, repos } from '../repositories';
import { deleteProjectSpeech, projectSpeechResidue } from '../speech/speech.service';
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
import { vaultProvider } from '../vault/vault.provider';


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

    // A vault root is a security boundary, so it is validated on the
    // request that sets it rather than trusted until an agent uses it.
    const vaultPath = dto.obsidianVaultPath
      ? await vaultProvider.confine(dto.obsidianVaultPath)
      : null;

    const now = new Date().toISOString();
    const project: Project = {
      id: newId(),
      name: dto.name.trim(),
      description: dto.description?.trim() ?? '',
      obsidianVaultPath: vaultPath,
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

    const vaultPath =
      dto.obsidianVaultPath !== undefined
        ? dto.obsidianVaultPath
          ? await vaultProvider.confine(dto.obsidianVaultPath)
          : null
        : existing.obsidianVaultPath;

    const updated: Project = {
      ...existing,
      ...dto,
      obsidianVaultPath: vaultPath,
      id: existing.id,
      updatedAt: new Date().toISOString(),
    };

    // The cached VaultService holds the old root.
    vaultProvider.invalidate(id);
    return repos().projects.update(id, updated);
  }

  /**
   * Deletes a project and everything that belongs to it.
   *
   * **The row goes first, and the rest is resumable cleanup.**
   *
   * With the row deleted last, a failure in any earlier step left a
   * project that the API still served: `getById` succeeded, so it could
   * be dispatched into and streamed from, while its team and room were
   * already gone. "Deleted but still answering" is the worse of the two
   * failure modes, so the row is removed first and DELETE becomes
   * truthful immediately.
   *
   * That ordering costs something, and the cost is the reason this
   * function looks the way it does: once the row is gone, `getById`
   * cannot find the project, so an interrupted delete could not be
   * retried — every attempt after the first answered 404 while the
   * leftovers stayed on disk. Reordering ALONE is worse than the bug it
   * fixes. So each store that this function touches must be able to say
   * "I still have something", and the resume branch below asks all of
   * them.
   *
   * Adding a store here means adding its probe to that branch. A
   * structural test enforces it, because the failure is silent: the new
   * store simply never gets cleaned up on a retry, and nothing reports
   * it.
   */
  async delete(id: EntityId): Promise<void> {
    const project = await repos().projects.findById(id);

    if (project) {
      // The row first, so nothing can serve this project from here on.
      await repos().projects.delete(id);
      if (project.teamId) await repos().teams.delete(project.teamId);
      await repos().rooms.deleteRoom(id);
      // Long-term memory is part of the project, not a side cache.
      // Without this its summarized conversation content stayed in the
      // index and was reloaded on every boot — a deleted project that
      // kept talking.
      await deleteProjectMemory(id);
      await deleteProjectSpeech(id);
      vaultProvider.invalidate(id);
      return;
    }

    // No row: either this project never existed, or a previous attempt
    // removed the row and then failed. Those two are distinguishable
    // only by what the other stores still hold, so they are asked.
    const residue =
      (await repos().teams.findByProjectId(id)) ??
      (await repos().rooms.findMeta(id)) ??
      ((await repos().rooms.findRecentMessages(id, 1)).length > 0 ? true : null) ??
      ((await projectMemoryResidue(id)) ? true : null) ??
      ((await projectSpeechResidue(id)) ? true : null);

    if (!residue) throw new NotFoundError('Project', id);

    // Finish the interrupted delete. Each step is idempotent, so a retry
    // that races another retry is harmless.
    const team = await repos().teams.findByProjectId(id);
    if (team) await repos().teams.delete(team.id);
    await repos().rooms.deleteRoom(id);
    await deleteProjectMemory(id);
    await deleteProjectSpeech(id);
    vaultProvider.invalidate(id);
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

    // A duplicated id used to behave differently per driver: the Map
    // driver stored the agent twice (it then spoke twice per broadcast
    // and shared one voice slot) while SQL's `IN` collapsed it and the
    // length check reported a non-existent agent as missing. Rejecting
    // it outright is the only answer that is the same everywhere.
    const unique = new Set(dto.agentIds);
    if (unique.size !== dto.agentIds.length) {
      throw new ValidationError('"agentIds" must not contain duplicates');
    }

    // Fails fast with 404 if any id is unknown:
    const agents = await agentService.getManyByIds(dto.agentIds);

    const now = new Date().toISOString();
    const team: Team = {
      id: newId(),
      projectId,
      name: dto.name?.trim() || `${project.name} Team`,
      agentIds: dto.agentIds,
      createdAt: now,
      updatedAt: now,
    };

    // One transaction, so a failure cannot leave the project pointing at
    // a team that was already deleted.
    await repos().teams.replaceForProject(team);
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

  /**
   * Composes the room read model: meta + a bounded slice of the transcript.
   *
   * A read never creates state. The earlier version called ensureRoom,
   * so reading a deleted project's room wrote a fresh room_meta row for
   * a project that no longer existed — and a test asserting the
   * transcript was empty passed while doing exactly that.
   */
  async getRoom(projectId: EntityId, limit = ROOM_HISTORY_LIMIT): Promise<RoomState> {
    const meta = await repos().rooms.findMeta(projectId);
    const messageHistory = await repos().rooms.findRecentMessages(projectId, limit);
    return {
      ...(meta
        ? { ...meta, lastSpeakerId: meta.lastSpeakerId ?? null }
        : {
            projectId,
            activeSpeakerId: null,
            lastSpeakerId: null,
            isAudioActive: false,
            updatedAt: new Date().toISOString(),
          }),
      messageHistory,
    };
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

/**
 * Clears every room's active speaker.
 *
 * **Run on BOOT.** The shutdown call is a courtesy; this one is the
 * guarantee.
 *
 * A dispatch interrupted mid-turn leaves the floor held, and no other
 * code path clears it. Clearing it only on the way out covers exactly
 * the shutdowns that reach the handler — and a floor is left held
 * precisely when one does not: SIGKILL, an OOM kill, a power loss, a
 * container evicted mid-dispatch. In every one of those the next boot
 * inherited a room that reported an agent speaking for ever and refused
 * every later dispatch, with no way to clear it short of editing the
 * database.
 *
 * This is the same shape as "a guard is worth its odds of being armed":
 * cleanup that runs on the happy path is not cleanup for the case that
 * needs it. Boot is the moment no in-flight dispatch can exist, which
 * makes it the only moment this is unconditionally safe — and it is why
 * it must run BEFORE the listener accepts a request.
 */
export async function releaseAllFloors(): Promise<void> {
  const projects = await repos().projects.findAll();
  await Promise.all(
    projects.map((project) =>
      projectService.setActiveSpeaker(project.id, null).catch(() => undefined),
    ),
  );
}
