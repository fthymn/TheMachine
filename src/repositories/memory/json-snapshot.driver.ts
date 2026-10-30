import { promises as fs } from 'fs';
import path from 'path';
import { MemoryDataset, emptyDataset } from './memory.repositories';

/**
 * JsonSnapshotDriver
 * ------------------------------------------------------------------
 * Optional durability for the in-memory driver: the whole dataset is
 * written to a JSON file after mutations and reloaded at boot.
 *
 * This is not a database and is not pretending to be one — it exists so
 * a dev restart does not wipe a working session, and, more usefully, so
 * the repository interfaces get exercised by a second implementation
 * with genuinely async, genuinely failable I/O. An abstraction that only
 * ever had one implementation has never actually been tested.
 *
 * Writes are debounced and serialized: a burst of agent turns produces
 * one file write, and two flushes never interleave.
 */
export class JsonSnapshotDriver {
  private timer: NodeJS.Timeout | null = null;
  private writing: Promise<void> = Promise.resolve();
  private pending = false;

  constructor(
    private readonly filePath: string,
    private readonly debounceMs = 250,
  ) {}

  /** Loads a previous snapshot, or returns an empty dataset. */
  async load(): Promise<MemoryDataset> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf-8');
      const parsed = JSON.parse(raw) as SerializedDataset;
      return deserialize(parsed);
    } catch (err) {
      if (isMissingFile(err)) return emptyDataset();
      console.warn(
        `[Snapshot] Could not read ${this.filePath}, starting empty: ${message(err)}`,
      );
      return emptyDataset();
    }
  }

  /** Schedules a debounced write. Safe to call on every mutation. */
  scheduleFlush(dataset: MemoryDataset): void {
    this.pending = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(dataset), this.debounceMs);
  }

  /** Forces an immediate write — used on shutdown. */
  async flush(dataset: MemoryDataset): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.pending) return;
    this.pending = false;

    // Chain onto the previous write so flushes never overlap.
    this.writing = this.writing.then(() => this.writeAtomic(dataset));
    return this.writing;
  }

  /** Write to a temp file then rename — a crash mid-write can't corrupt the snapshot. */
  private async writeAtomic(dataset: MemoryDataset): Promise<void> {
    const tmp = `${this.filePath}.tmp`;
    try {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await fs.writeFile(tmp, JSON.stringify(serialize(dataset), null, 2), 'utf-8');
      await fs.rename(tmp, this.filePath);
    } catch (err) {
      // Persistence failure must never take the room down.
      console.error(`[Snapshot] Write failed: ${message(err)}`);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Maps don't survive JSON.stringify — convert to arrays and back.      */
/* ------------------------------------------------------------------ */

interface SerializedDataset {
  agents: unknown[];
  projects: unknown[];
  teams: unknown[];
  roomMeta: unknown[];
  messages: Array<[string, unknown[]]>;
  vectors?: unknown[];
}

function serialize(dataset: MemoryDataset): SerializedDataset {
  return {
    agents: [...dataset.agents.values()],
    projects: [...dataset.projects.values()],
    teams: [...dataset.teams.values()],
    roomMeta: [...dataset.roomMeta.values()],
    messages: [...dataset.messages.entries()],
    vectors: dataset.vectors,
  };
}

function deserialize(raw: SerializedDataset): MemoryDataset {
  const dataset = emptyDataset();
  for (const a of raw.agents ?? []) dataset.agents.set((a as { id: string }).id, a as never);
  for (const p of raw.projects ?? []) dataset.projects.set((p as { id: string }).id, p as never);
  for (const t of raw.teams ?? []) dataset.teams.set((t as { id: string }).id, t as never);
  for (const m of raw.roomMeta ?? []) {
    dataset.roomMeta.set((m as { projectId: string }).projectId, m as never);
  }
  for (const [projectId, log] of raw.messages ?? []) {
    dataset.messages.set(projectId, log as never);
  }
  dataset.vectors = raw.vectors ?? [];
  return dataset;
}

function isMissingFile(err: unknown): boolean {
  return (err as { code?: string })?.code === 'ENOENT';
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
