import { env } from '../config/env';
import { vectorStore } from '../memory/memory.store';
import { MemoryRecord } from '../memory/vector.types';
import { RepositoryContainer } from './repository.types';
import {
  MemoryAgentRepository,
  MemoryDataset,
  MemoryProjectRepository,
  MemoryRoomRepository,
  MemoryTeamRepository,
  emptyDataset,
} from './memory/memory.repositories';
import { JsonSnapshotDriver } from './memory/json-snapshot.driver';
import { SqliteDriver } from './sqlite/sqlite.driver';

/**
 * repositories/index.ts
 * ------------------------------------------------------------------
 * Composition root for persistence. This is the one file that knows
 * which storage engine is in use; no service, controller or route does.
 *
 * Three drivers ship, all behind the same interfaces:
 *   sqlite — a real SQL database (default)
 *   file   — JSON snapshot, useful for inspecting state by hand
 *   memory — volatile, for tests
 *
 * Having more than one is not redundancy. An abstraction with a single
 * implementation has never been tested, and the parity suite runs the
 * same assertions against each driver to prove the contract holds.
 */

let container: RepositoryContainer | null = null;

/* --- Map-backed drivers (file / memory) --- */
let dataset: MemoryDataset = emptyDataset();
let snapshot: JsonSnapshotDriver | null = null;

/* --- SQL driver --- */
let sqlite: SqliteDriver | null = null;

/** Accessor used by the service layer. Throws if called before init. */
export function repos(): RepositoryContainer {
  if (!container) {
    throw new Error('Persistence not initialized — call initPersistence() first');
  }
  return container;
}

export async function initPersistence(): Promise<void> {
  switch (env.storage.driver) {
    case 'sqlite': {
      sqlite = new SqliteDriver(env.storage.sqlitePath);
      container = sqlite.container();
      vectorStore.import(sqlite.loadMemory());
      break;
    }

    case 'file': {
      snapshot = new JsonSnapshotDriver(env.storage.snapshotPath);
      dataset = await snapshot.load();
      console.log(`[Persistence] file driver — snapshot: ${env.storage.snapshotPath}`);
      vectorStore.import((dataset.vectors ?? []) as MemoryRecord[]);
      container = mapContainer(() => {
        dataset.vectors = vectorStore.export();
        snapshot?.scheduleFlush(dataset);
      });
      break;
    }

    case 'memory': {
      dataset = emptyDataset();
      console.log('[Persistence] memory driver — state is not durable');
      vectorStore.import([]);
      container = mapContainer(() => undefined);
      break;
    }
  }
}

/**
 * True when a previous run's data was restored, so the seeder skips
 * itself rather than duplicating the roster on every boot.
 */
export async function hasExistingData(): Promise<boolean> {
  if (!container) return false;
  const [projects, agents] = await Promise.all([
    container.projects.findAll(),
    container.agents.findAll(),
  ]);
  return projects.length > 0 || agents.length > 0;
}

/**
 * Persists one memory record.
 *
 * Takes the record rather than re-exporting the whole index: the
 * previous version rewrote every row for each new note, which at a few
 * thousand records meant megabytes of JSON serialization and thousands
 * of upserts blocking a synchronous API — after every dispatch.
 */
export function persistMemoryRecord(record: MemoryRecord): void {
  if (sqlite) {
    sqlite.saveMemoryRecord(record);
    return;
  }
  dataset.vectors = vectorStore.export();
  snapshot?.scheduleFlush(dataset);
}

/**
 * Drops a project's long-term memory from both the index and storage.
 *
 * Lives here rather than in MemoryService so deleting a project does not
 * depend on summarization, embeddings or a provider being reachable: a
 * delete has to work with Ollama switched off. Removing it from the
 * index alone was not enough — the SQL path was upsert-only, so the rows
 * were reloaded on the next boot and a deleted project kept talking.
 */
export async function deleteProjectMemory(projectId: string): Promise<void> {
  await vectorStore.deleteByProject(projectId);
  if (sqlite) {
    sqlite.deleteMemoryByProject(projectId);
    return;
  }
  dataset.vectors = vectorStore.export();
  snapshot?.scheduleFlush(dataset);
}

/**
 * Whether any long-term memory of this project is still stored.
 *
 * `ProjectService.delete` removes the project row first and resumes from
 * residue, so every store it touches has to be able to answer "do I still
 * have something?". Without this, one `SQLITE_BUSY` from
 * `deleteMemoryByProject` left the records in place while the row was
 * already gone — and then every retry answered 404 and the summarized
 * conversation stayed in the index, reloaded on every boot. A deleted
 * project that kept talking, which is the exact sentence that justifies
 * the delete call itself.
 *
 * Both halves are asked, because the live index and the durable table can
 * disagree: the index is hydrated from the table on boot, so a failure
 * that cleared one and not the other is precisely the state a retry has
 * to see.
 */
export async function projectMemoryResidue(projectId: string): Promise<boolean> {
  if ((await vectorStore.listByProject(projectId)).length > 0) return true;
  return sqlite ? sqlite.countMemoryByProject(projectId) > 0 : false;
}

/** Flushes pending writes and closes handles. Call on SIGINT/SIGTERM. */
export async function shutdownPersistence(): Promise<void> {
  if (sqlite) {
    // Writes are already committed; memory is the only thing batched.
    sqlite.saveMemory(vectorStore.export());
    sqlite.close();
    sqlite = null;
    return;
  }
  dataset.vectors = vectorStore.export();
  await snapshot?.flush(dataset);
}

/** Test hook: wipes state and installs a pure in-memory container. */
export function resetPersistenceForTests(): void {
  sqlite = null;
  snapshot = null;
  dataset = emptyDataset();
  vectorStore.import([]);
  container = mapContainer(() => undefined);
}

/** Test hook: swaps in an arbitrary container, used by the parity suite. */
export function usePersistenceForTests(custom: RepositoryContainer): void {
  container = custom;
}

function mapContainer(onChange: () => void): RepositoryContainer {
  return {
    agents: new MemoryAgentRepository(dataset.agents, onChange),
    projects: new MemoryProjectRepository(dataset.projects, onChange),
    teams: new MemoryTeamRepository(dataset.teams, onChange),
    rooms: new MemoryRoomRepository(dataset.roomMeta, dataset.messages, onChange),
  };
}

export * from './repository.types';
