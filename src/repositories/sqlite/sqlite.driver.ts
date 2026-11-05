import path from 'path';
import { mkdirSync } from 'fs';
import { DatabaseSync } from 'node:sqlite';
import { MemoryRecord } from '../../memory/vector.types';
import { RepositoryContainer } from '../repository.types';
import { migrate } from './schema';
import {
  SqliteAgentRepository,
  SqliteProjectRepository,
  SqliteRoomRepository,
  SqliteTeamRepository,
} from './sqlite.repositories';

/**
 * SqliteDriver — opens the database, migrates it, and builds the
 * repository container.
 *
 * node:sqlite rather than better-sqlite3 or an ORM: it ships with Node
 * 22, so a real SQL database costs zero dependencies and zero native
 * build step. The same reasoning that kept the provider SDKs out.
 */
export class SqliteDriver {
  private readonly db: DatabaseSync;

  constructor(filePath: string) {
    if (filePath !== ':memory:') {
      mkdirSync(path.dirname(filePath), { recursive: true });
    }
    this.db = new DatabaseSync(filePath);

    // WAL lets readers proceed during a write, which matters once SSE
    // consumers poll a room while a dispatch is writing turns.
    if (filePath !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL');
    // On for any constraint a future migration declares. The current
    // schema has none: every cascade is explicit in ProjectService,
    // because a room's deletion order matters to the vector index too.
    this.db.exec('PRAGMA foreign_keys = ON');

    const version = migrate(this.db);
    console.log(`[Persistence] sqlite driver — ${filePath} (schema v${version})`);
  }

  container(): RepositoryContainer {
    return {
      agents: new SqliteAgentRepository(this.db),
      projects: new SqliteProjectRepository(this.db),
      teams: new SqliteTeamRepository(this.db),
      rooms: new SqliteRoomRepository(this.db),
    };
  }

  /* ---------------------------------------------------------------- */
  /* Vector memory                                                     */
  /* ---------------------------------------------------------------- */

  /**
   * Embeddings are stored as JSON text rather than a blob.
   *
   * Cosine search happens in process over a loaded index, so the column
   * is never queried arithmetically — and JSON stays readable when
   * debugging why a recall missed. A float32 blob would be the right
   * call only once the database does the distance computation, which is
   * the point at which pgvector replaces this anyway.
   */
  loadMemory(): MemoryRecord[] {
    const rows = this.db.prepare('SELECT * FROM memory_records').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((row) => ({
      id: row.id as string,
      projectId: row.project_id as string,
      kind: row.kind as MemoryRecord['kind'],
      text: row.text as string,
      embedding: row.embedding ? (JSON.parse(row.embedding as string) as number[]) : null,
      metadata: JSON.parse((row.metadata as string) || '{}') as Record<string, unknown>,
      createdAt: row.created_at as string,
    }));
  }

  /**
   * Upserts a single record.
   *
   * saveMemory() rewrote the whole index for one new note: at a few
   * thousand records that is megabytes of JSON serialization and
   * thousands of upserts blocking a synchronous API, after every
   * dispatch. The bulk path is kept for shutdown only.
   */
  saveMemoryRecord(record: MemoryRecord): void {
    this.memoryUpsert().run(
      record.id,
      record.projectId,
      record.kind,
      record.text,
      record.embedding ? JSON.stringify(record.embedding) : null,
      JSON.stringify(record.metadata),
      record.createdAt,
    );
  }

  /** Removes a project's records, so a deleted project's memory stays deleted. */
  deleteMemoryByProject(projectId: string): void {
    this.db.prepare('DELETE FROM memory_records WHERE project_id = ?').run(projectId);
  }

  saveMemory(records: MemoryRecord[]): void {
    const insert = this.memoryUpsert();

    this.db.exec('BEGIN');
    try {
      for (const record of records) {
        insert.run(
          record.id,
          record.projectId,
          record.kind,
          record.text,
          record.embedding ? JSON.stringify(record.embedding) : null,
          JSON.stringify(record.metadata),
          record.createdAt,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private memoryUpsert() {
    return this.db.prepare(
      `INSERT INTO memory_records (id, project_id, kind, text, embedding, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         kind = excluded.kind, text = excluded.text,
         embedding = excluded.embedding, metadata = excluded.metadata`,
    );
  }

  close(): void {
    this.db.close();
  }
}
