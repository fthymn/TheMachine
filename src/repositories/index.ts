import { env } from '../config/env';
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
import { vectorStore } from '../memory/memory.store';
import { MemoryRecord } from '../memory/vector.types';

/**
 * repositories/index.ts
 * ------------------------------------------------------------------
 * Composition root for persistence. This is the one file that changes
 * when PostgreSQL arrives: build a different container, export it, done.
 * No service, controller or route is aware of the storage engine.
 *
 * `initPersistence()` must run before the app serves traffic — it loads
 * any previous snapshot and installs the repositories.
 */

let container: RepositoryContainer | null = null;
let dataset: MemoryDataset = emptyDataset();
let snapshot: JsonSnapshotDriver | null = null;

/** Accessor used by the service layer. Throws if called before init. */
export function repos(): RepositoryContainer {
  if (!container) {
    throw new Error('Persistence not initialized — call initPersistence() first');
  }
  return container;
}

export async function initPersistence(): Promise<void> {
  const useSnapshot = env.storage.driver === 'file';

  if (useSnapshot) {
    snapshot = new JsonSnapshotDriver(env.storage.snapshotPath);
    dataset = await snapshot.load();
    console.log(`[Persistence] file driver — snapshot: ${env.storage.snapshotPath}`);
  } else {
    dataset = emptyDataset();
    console.log('[Persistence] memory driver — state is not durable');
  }

  // The vector store keeps its own in-process index; the dataset is
  // where it is serialized from and restored into.
  vectorStore.import((dataset.vectors ?? []) as MemoryRecord[]);

  const onChange = (): void => {
    dataset.vectors = vectorStore.export();
    snapshot?.scheduleFlush(dataset);
  };

  container = {
    agents: new MemoryAgentRepository(dataset.agents, onChange),
    projects: new MemoryProjectRepository(dataset.projects, onChange),
    teams: new MemoryTeamRepository(dataset.teams, onChange),
    rooms: new MemoryRoomRepository(dataset.roomMeta, dataset.messages, onChange),
  };
}

/** True when a previous snapshot was restored — lets the seeder skip itself. */
export function hasExistingData(): boolean {
  return dataset.projects.size > 0 || dataset.agents.size > 0;
}

/** Flushes pending writes. Call on SIGINT/SIGTERM. */
export async function shutdownPersistence(): Promise<void> {
  dataset.vectors = vectorStore.export();
  await snapshot?.flush(dataset);
}

/**
 * Memory records are written outside the repository mutation path, so
 * they would otherwise only reach disk when something else changed.
 */
export function persistMemory(): void {
  dataset.vectors = vectorStore.export();
  snapshot?.scheduleFlush(dataset);
}

/** Test hook: wipes state and reinstalls a pure in-memory container. */
export function resetPersistenceForTests(): void {
  dataset = emptyDataset();
  snapshot = null;
  vectorStore.import([]);
  const noop = (): void => {};
  container = {
    agents: new MemoryAgentRepository(dataset.agents, noop),
    projects: new MemoryProjectRepository(dataset.projects, noop),
    teams: new MemoryTeamRepository(dataset.teams, noop),
    rooms: new MemoryRoomRepository(dataset.roomMeta, dataset.messages, noop),
  };
}

export * from './repository.types';
