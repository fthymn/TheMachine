import type { DatabaseSync } from 'node:sqlite';
import {
  Agent,
  AgentProvider,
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
import { NotFoundError } from '../../utils/app-error';

/**
 * sqlite.repositories.ts
 * ------------------------------------------------------------------
 * The real-database implementation of the repository contract.
 *
 * node:sqlite is synchronous, which is exactly why the interfaces were
 * made async in the persistence sprint: the service layer never had to
 * know, and nothing above this file changes. The async wrappers here are
 * the proof that decision was right.
 *
 * Every row is mapped explicitly rather than spread. A `SELECT *` spread
 * into a domain object silently carries snake_case columns and SQLite's
 * integer booleans into the API response; mapping by hand is where the
 * type system can still help.
 */

type Row = Record<string, unknown>;

/**
 * Rolls back without masking the error that caused it.
 *
 * `ROLLBACK` with no active transaction throws "cannot rollback - no
 * transaction is active" — which would replace the real failure, for
 * instance an I/O error SQLite had already rolled back itself.
 */
function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK');
  } catch {
    // Already rolled back, or never started.
  }
}

export class SqliteAgentRepository implements IAgentRepository {
  constructor(private readonly db: DatabaseSync) {}

  async findById(id: EntityId): Promise<Agent | null> {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as Row | undefined;
    return row ? toAgent(row) : null;
  }

  async findAll(): Promise<Agent[]> {
    const rows = this.db.prepare('SELECT * FROM agents ORDER BY created_at, id').all() as Row[];
    return rows.map(toAgent);
  }

  /** One query rather than N — the reason this method exists on the interface. */
  async findByIds(ids: EntityId[]): Promise<Agent[]> {
    if (ids.length === 0) return [];
    // Deduplicated because `IN` collapses repeats: a caller passing the
    // same id twice got one row back, and a naive length comparison
    // upstream then reported a non-existent agent as missing.
    const unique = [...new Set(ids)];
    const placeholders = unique.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM agents WHERE id IN (${placeholders})`)
      .all(...unique) as Row[];
    return rows.map(toAgent);
  }

  async create(entity: Agent): Promise<Agent> {
    this.db
      .prepare(
        `INSERT INTO agents
         (id, name, title, backstory, provider, model_name, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entity.id,
        entity.name,
        entity.title,
        entity.backstory,
        entity.provider,
        entity.modelName,
        entity.isActive ? 1 : 0,
        entity.createdAt,
        entity.updatedAt,
      );
    return entity;
  }

  async update(id: EntityId, entity: Agent): Promise<Agent> {
    const result = this.db
      .prepare(
        `UPDATE agents SET name = ?, title = ?, backstory = ?, provider = ?,
         model_name = ?, is_active = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        entity.name,
        entity.title,
        entity.backstory,
        entity.provider,
        entity.modelName,
        entity.isActive ? 1 : 0,
        entity.updatedAt,
        id,
      );
    // An UPDATE matching no row changed nothing, so returning `entity`
    // would report a write that never happened.
    if (Number(result.changes) === 0) throw new NotFoundError('Agent', id);
    return entity;
  }

  async delete(id: EntityId): Promise<boolean> {
    const result = this.db.prepare('DELETE FROM agents WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }
}

export class SqliteProjectRepository implements IProjectRepository {
  constructor(private readonly db: DatabaseSync) {}

  async findById(id: EntityId): Promise<Project | null> {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Row | undefined;
    return row ? toProject(row) : null;
  }

  async findAll(): Promise<Project[]> {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY created_at, id').all() as Row[];
    return rows.map(toProject);
  }

  async create(entity: Project): Promise<Project> {
    this.db
      .prepare(
        `INSERT INTO projects
         (id, name, description, obsidian_vault_path, team_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entity.id,
        entity.name,
        entity.description,
        entity.obsidianVaultPath,
        entity.teamId,
        entity.createdAt,
        entity.updatedAt,
      );
    return entity;
  }

  async update(id: EntityId, entity: Project): Promise<Project> {
    const result = this.db
      .prepare(
        `UPDATE projects SET name = ?, description = ?, obsidian_vault_path = ?,
         team_id = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        entity.name,
        entity.description,
        entity.obsidianVaultPath,
        entity.teamId,
        entity.updatedAt,
        id,
      );
    if (Number(result.changes) === 0) throw new NotFoundError('Project', id);
    return entity;
  }

  async delete(id: EntityId): Promise<boolean> {
    const result = this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }
}

export class SqliteTeamRepository implements ITeamRepository {
  constructor(private readonly db: DatabaseSync) {}

  private rollbackQuietly(): void {
    rollbackQuietly(this.db);
  }

  async findById(id: EntityId): Promise<Team | null> {
    const row = this.db.prepare('SELECT * FROM teams WHERE id = ?').get(id) as Row | undefined;
    return row ? this.hydrate(row) : null;
  }

  async findAll(): Promise<Team[]> {
    const rows = this.db.prepare('SELECT * FROM teams ORDER BY created_at, id').all() as Row[];
    return rows.map((row) => this.hydrate(row));
  }

  async findByProjectId(projectId: EntityId): Promise<Team | null> {
    const row = this.db
      .prepare('SELECT * FROM teams WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT 1')
      .get(projectId) as Row | undefined;
    return row ? this.hydrate(row) : null;
  }

  async create(entity: Team): Promise<Team> {
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO teams (id, project_id, name, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(entity.id, entity.projectId, entity.name, entity.createdAt, entity.updatedAt);
      this.writeMembers(entity);
      this.db.exec('COMMIT');
    } catch (err) {
      this.rollbackQuietly();
      throw err;
    }
    return entity;
  }

  async update(id: EntityId, entity: Team): Promise<Team> {
    // The row would keep `id` while the returned object claimed the
    // other. The services already force these to agree; this makes a
    // future caller that does not fail loudly.
    if (entity.id !== id) {
      throw new Error(`Team id mismatch: updating ${id} with entity ${entity.id}`);
    }
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare('UPDATE teams SET project_id = ?, name = ?, updated_at = ? WHERE id = ?')
        .run(entity.projectId, entity.name, entity.updatedAt, id);
      this.db.prepare('DELETE FROM team_agents WHERE team_id = ?').run(id);
      this.writeMembers(entity);
      this.db.exec('COMMIT');
    } catch (err) {
      this.rollbackQuietly();
      throw err;
    }
    return entity;
  }

  async delete(id: EntityId): Promise<boolean> {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM team_agents WHERE team_id = ?').run(id);
      const result = this.db.prepare('DELETE FROM teams WHERE id = ?').run(id);
      this.db.exec('COMMIT');
      return Number(result.changes) > 0;
    } catch (err) {
      this.rollbackQuietly();
      throw err;
    }
  }

  async replaceForProject(team: Team): Promise<Team> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Insert the replacement first, then drop the others: if anything
      // in this transaction fails, the project is left with its original
      // team rather than with none.
      this.db
        .prepare(
          `INSERT INTO teams (id, project_id, name, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(team.id, team.projectId, team.name, team.createdAt, team.updatedAt);
      this.writeMembers(team);

      const stale = this.db
        .prepare('SELECT id FROM teams WHERE project_id = ? AND id != ?')
        .all(team.projectId, team.id) as Array<{ id: string }>;
      for (const row of stale) {
        this.db.prepare('DELETE FROM team_agents WHERE team_id = ?').run(row.id);
        this.db.prepare('DELETE FROM teams WHERE id = ?').run(row.id);
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.rollbackQuietly();
      throw err;
    }
    return team;
  }

  private writeMembers(team: Team): void {
    const insert = this.db.prepare(
      'INSERT INTO team_agents (team_id, agent_id, position) VALUES (?, ?, ?)',
    );
    team.agentIds.forEach((agentId, index) => insert.run(team.id, agentId, index));
  }

  /** Roster order is read back from `position`, because turn-taking depends on it. */
  private hydrate(row: Row): Team {
    const members = this.db
      .prepare('SELECT agent_id FROM team_agents WHERE team_id = ? ORDER BY position')
      .all(row.id as string) as Array<{ agent_id: string }>;

    return {
      id: row.id as string,
      projectId: row.project_id as string,
      name: row.name as string,
      agentIds: members.map((m) => m.agent_id),
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    };
  }
}

export class SqliteRoomRepository implements IRoomRepository {
  constructor(private readonly db: DatabaseSync) {}

  private rollbackQuietly(): void {
    rollbackQuietly(this.db);
  }

  async findMeta(projectId: EntityId): Promise<RoomMeta | null> {
    const row = this.db
      .prepare('SELECT * FROM room_meta WHERE project_id = ?')
      .get(projectId) as Row | undefined;
    return row ? toRoomMeta(row) : null;
  }

  async saveMeta(meta: RoomMeta): Promise<RoomMeta> {
    this.db
      .prepare(
        `INSERT INTO room_meta
           (project_id, active_speaker_id, last_speaker_id, is_audio_active, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (project_id) DO UPDATE SET
           active_speaker_id = excluded.active_speaker_id,
           last_speaker_id   = excluded.last_speaker_id,
           is_audio_active   = excluded.is_audio_active,
           updated_at        = excluded.updated_at`,
      )
      .run(
        meta.projectId,
        meta.activeSpeakerId,
        meta.lastSpeakerId,
        meta.isAudioActive ? 1 : 0,
        meta.updatedAt,
      );
    return meta;
  }

  async appendMessage(message: RoomMessage): Promise<RoomMessage> {
    // Sequence is per-project so each room's transcript is ordered
    // independently of how busy the others are.
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM room_messages WHERE project_id = ?')
      .get(message.projectId) as { next: number };

    this.db
      .prepare(
        `INSERT INTO room_messages
           (id, project_id, sender_id, sender_type, content, timestamp, seq)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.id,
        message.projectId,
        message.senderId,
        message.senderType,
        message.content,
        message.timestamp,
        row.next,
      );
    return message;
  }

  /** Newest `limit` rows, returned oldest-first for transcript use. */
  async findRecentMessages(projectId: EntityId, limit: number): Promise<RoomMessage[]> {
    // SQLite treats a negative LIMIT as unlimited, so a misconfigured
    // CONTEXT_WINDOW_MESSAGES turned every turn into a full-transcript
    // load here while the Map driver returned nothing. Same answer on
    // both now.
    if (limit <= 0) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM room_messages WHERE project_id = ? ORDER BY seq DESC LIMIT ?
         ) ORDER BY seq ASC`,
      )
      .all(projectId, limit) as Row[];
    return rows.map(toRoomMessage);
  }

  async deleteRoom(projectId: EntityId): Promise<void> {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM room_messages WHERE project_id = ?').run(projectId);
      this.db.prepare('DELETE FROM room_meta WHERE project_id = ?').run(projectId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.rollbackQuietly();
      throw err;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Row mappers — SQLite has no booleans and no null-vs-undefined.      */
/* ------------------------------------------------------------------ */

function toAgent(row: Row): Agent {
  return {
    id: row.id as string,
    name: row.name as string,
    title: row.title as string,
    backstory: row.backstory as string,
    provider: row.provider as AgentProvider,
    modelName: row.model_name as string,
    isActive: Number(row.is_active) === 1,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function toProject(row: Row): Project {
  return {
    id: row.id as string,
    name: row.name as string,
    description: row.description as string,
    // SQLite returns null, and the domain model says null — not undefined.
    obsidianVaultPath: (row.obsidian_vault_path as string | null) ?? null,
    teamId: (row.team_id as string | null) ?? null,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function toRoomMeta(row: Row): RoomMeta {
  return {
    projectId: row.project_id as string,
    activeSpeakerId: (row.active_speaker_id as string | null) ?? null,
    lastSpeakerId: (row.last_speaker_id as string | null) ?? null,
    isAudioActive: Number(row.is_audio_active) === 1,
    updatedAt: row.updated_at as string,
  };
}

function toRoomMessage(row: Row): RoomMessage {
  return {
    id: row.id as string,
    projectId: row.project_id as string,
    senderId: row.sender_id as string,
    senderType: row.sender_type as RoomMessage['senderType'],
    content: row.content as string,
    timestamp: row.timestamp as string,
  };
}
