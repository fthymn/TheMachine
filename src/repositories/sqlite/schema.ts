import type { DatabaseSync } from 'node:sqlite';

/**
 * schema.ts
 * ------------------------------------------------------------------
 * Versioned, idempotent migrations keyed on SQLite's `user_version`
 * pragma. Each migration runs exactly once, in order, and the pragma is
 * bumped inside the same transaction — so an interrupted migration
 * leaves the database at the previous version rather than half-applied.
 */

interface Migration {
  version: number;
  statements: string[];
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    statements: [
      `CREATE TABLE IF NOT EXISTS agents (
         id          TEXT PRIMARY KEY,
         name        TEXT NOT NULL,
         title       TEXT NOT NULL,
         backstory   TEXT NOT NULL,
         provider    TEXT NOT NULL,
         model_name  TEXT NOT NULL,
         is_active   INTEGER NOT NULL,
         created_at  TEXT NOT NULL,
         updated_at  TEXT NOT NULL
       )`,

      `CREATE TABLE IF NOT EXISTS projects (
         id                  TEXT PRIMARY KEY,
         name                TEXT NOT NULL,
         description         TEXT NOT NULL,
         obsidian_vault_path TEXT,
         team_id             TEXT,
         created_at          TEXT NOT NULL,
         updated_at          TEXT NOT NULL
       )`,

      `CREATE TABLE IF NOT EXISTS teams (
         id         TEXT PRIMARY KEY,
         project_id TEXT NOT NULL,
         name       TEXT NOT NULL,
         created_at TEXT NOT NULL,
         updated_at TEXT NOT NULL
       )`,

      /* The join table the normalized Team model was designed for since
         Sprint 1. `position` preserves roster order, which drives
         turn-taking — a plain set would lose it. */
      `CREATE TABLE IF NOT EXISTS team_agents (
         team_id  TEXT NOT NULL,
         agent_id TEXT NOT NULL,
         position INTEGER NOT NULL,
         PRIMARY KEY (team_id, agent_id)
       )`,

      `CREATE INDEX IF NOT EXISTS idx_teams_project ON teams (project_id)`,

      `CREATE TABLE IF NOT EXISTS room_meta (
         project_id        TEXT PRIMARY KEY,
         active_speaker_id TEXT,
         last_speaker_id   TEXT,
         is_audio_active   INTEGER NOT NULL,
         updated_at        TEXT NOT NULL
       )`,

      /* Messages as their own table, which is the whole reason RoomMeta
         and RoomState were split: an append is one INSERT. */
      `CREATE TABLE IF NOT EXISTS room_messages (
         id          TEXT PRIMARY KEY,
         project_id  TEXT NOT NULL,
         sender_id   TEXT NOT NULL,
         sender_type TEXT NOT NULL,
         content     TEXT NOT NULL,
         timestamp   TEXT NOT NULL,
         /* Monotonic tiebreaker: several messages can share an ISO
            timestamp at millisecond resolution, and ordering by
            timestamp alone would make the transcript non-deterministic. */
         seq         INTEGER NOT NULL
       )`,

      `CREATE INDEX IF NOT EXISTS idx_messages_project_seq
         ON room_messages (project_id, seq)`,

      `CREATE TABLE IF NOT EXISTS memory_records (
         id         TEXT PRIMARY KEY,
         project_id TEXT NOT NULL,
         kind       TEXT NOT NULL,
         text       TEXT NOT NULL,
         embedding  TEXT,
         metadata   TEXT NOT NULL,
         created_at TEXT NOT NULL
       )`,

      `CREATE INDEX IF NOT EXISTS idx_memory_project ON memory_records (project_id)`,
    ],
  },
  {
    version: 2,
    statements: [
      /* The model that produced an embedding. Written by MemoryService
         from the start, but there was no column to put it in — so the
         field survived on the JSON driver and vanished on this one,
         which is also what made the dimension-mismatch warning unable
         to say which model a record came from. */
      `ALTER TABLE memory_records ADD COLUMN embedding_model TEXT`,
    ],
  },
];

export function migrate(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  let current = row.user_version ?? 0;

  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;

    db.exec('BEGIN');
    try {
      for (const statement of migration.statements) db.exec(statement);
      // Pragmas cannot be parameterized, and the version is a literal
      // from this file — never user input.
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec('COMMIT');
      current = migration.version;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  return current;
}
