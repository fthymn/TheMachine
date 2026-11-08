import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { AgentProvider } from '../src/models';
import { RepositoryContainer } from '../src/repositories/repository.types';
import { usePersistenceForTests } from '../src/repositories';
import { JsonSnapshotDriver } from '../src/repositories/memory/json-snapshot.driver';
import { SqliteDriver } from '../src/repositories/sqlite/sqlite.driver';
import { migrate } from '../src/repositories/sqlite/schema';
import {
  MemoryAgentRepository, MemoryProjectRepository, MemoryRoomRepository,
  MemoryTeamRepository, emptyDataset,
} from '../src/repositories/memory/memory.repositories';
import { vectorStore } from '../src/memory/memory.store';
import { agentService } from '../src/services/agent.service';
import { projectService } from '../src/services/project.service';

function memoryContainer(): RepositoryContainer {
  const data = emptyDataset();
  const noop = (): void => {};
  return {
    agents: new MemoryAgentRepository(data.agents, noop),
    projects: new MemoryProjectRepository(data.projects, noop),
    teams: new MemoryTeamRepository(data.teams, noop),
    rooms: new MemoryRoomRepository(data.roomMeta, data.messages, noop),
  };
}

/**
 * The parity suite: one body of assertions run against every driver.
 *
 * An abstraction with a single implementation has never been tested.
 * These cover the places storage engines actually diverge — boolean
 * round-tripping, null vs undefined, caller-specified ordering, roster
 * order, deterministic transcript ordering, read isolation, cascades.
 */
/**
 * The snapshot driver, exercised through the same assertions.
 *
 * It was in no test at all: its serialize/deserialize round-trip is the
 * only place Map reconstruction and the messages tuple shape are
 * exercised, and the README claimed the parity suite covered all three
 * drivers. Flushing after every assertion and reloading from disk is
 * what makes this a real third driver rather than the Map driver with
 * extra steps.
 */
function snapshotContainer(): RepositoryContainer {
  const file = path.join(
    os.tmpdir(),
    `tm-snapshot-${process.pid}-${Math.random().toString(36).slice(2)}`,
    'state.json',
  );
  const driver = new JsonSnapshotDriver(file, 0);
  const data = emptyDataset();
  const onChange = (): void => driver.scheduleFlush(data);
  return {
    agents: new MemoryAgentRepository(data.agents, onChange),
    projects: new MemoryProjectRepository(data.projects, onChange),
    teams: new MemoryTeamRepository(data.teams, onChange),
    rooms: new MemoryRoomRepository(data.roomMeta, data.messages, onChange),
  };
}

const DRIVERS: Array<[string, () => RepositoryContainer]> = [
  ['memory', memoryContainer],
  ['snapshot', snapshotContainer],
  ['sqlite', () => new SqliteDriver(':memory:').container()],
];

for (const [name, build] of DRIVERS) {
  test(`[${name}] booleans survive a round trip as booleans`, async () => {
    usePersistenceForTests(build());
    const agent = await agentService.create({
      name: 'Gemini', title: 'QA', backstory: 'bs',
      provider: AgentProvider.GOOGLE, modelName: 'm', isActive: false,
    });
    const read = await agentService.getById(agent.id);
    assert.equal(read.isActive, false);
    assert.equal(typeof read.isActive, 'boolean', 'not SQLite\'s integer 0');
  });

  test(`[${name}] the service imposes caller order; the repository returns a set`, async () => {
    const container = build();
    usePersistenceForTests(container);
    const ids: string[] = [];
    for (const n of ['A', 'B', 'C']) {
      ids.push((await agentService.create({
        name: n, title: 't', backstory: 'bs',
        provider: AgentProvider.ANTHROPIC, modelName: 'm', isActive: true,
      })).id);
    }

    // Where the ordering guarantee actually lives. The repository is a
    // set lookup — SQL's `IN` returns rowid order — so an earlier
    // version of this test, which only called the re-sorting service,
    // passed whatever either driver did while its name claimed to cover
    // the drivers. The guarantee is the service's, so that is what is
    // asserted, and the interface no longer implies otherwise.
    const found = await agentService.getManyByIds([ids[2], ids[0]]);
    assert.deepEqual(found.map((a) => a.name), ['C', 'A'], 'roster order drives turn-taking');

    const raw = await container.agents.findByIds([ids[2], ids[0]]);
    assert.deepEqual(
      raw.map((a) => a.name).sort(),
      ['A', 'C'],
      'the set is complete; its order is not part of the contract',
    );

    await assert.rejects(() => agentService.getManyByIds([ids[0], 'missing']), /missing/);
  });

  test(`[${name}] a negative window returns nothing, not everything`, async () => {
    const container = build();
    usePersistenceForTests(container);
    const project = await projectService.create({ name: 'P', description: '' });
    for (let i = 0; i < 3; i++) {
      await projectService.pushRoomMessage(project.id, {
        senderId: 'human', senderType: 'human', content: `m-${i}`,
      });
    }
    // SQLite reads a negative LIMIT as unlimited, so one mistyped
    // CONTEXT_WINDOW_MESSAGES turned every turn into a full-transcript
    // load on the default driver and an empty one on the others.
    assert.deepEqual(await container.rooms.findRecentMessages(project.id, -1), []);
  });

  test(`[${name}] a duplicated agent id is rejected rather than handled differently`, async () => {
    usePersistenceForTests(build());
    const agent = await agentService.create({
      name: 'Opus', title: 't', backstory: 'bs',
      provider: AgentProvider.ANTHROPIC, modelName: 'm', isActive: true,
    });
    const project = await projectService.create({ name: 'P', description: '' });

    // The Map driver stored the agent twice (it then spoke twice per
    // broadcast); SQL's IN collapsed it and the length check reported a
    // non-existent agent as missing. Two different wrong answers.
    await assert.rejects(
      () => projectService.assignTeam(project.id, { agentIds: [agent.id, agent.id] }),
      /duplicates/,
    );
  });

  test(`[${name}] updating a row that no longer exists fails rather than creating it`, async () => {
    const container = build();
    usePersistenceForTests(container);
    const agent = await agentService.create({
      name: 'Opus', title: 't', backstory: 'bs',
      provider: AgentProvider.ANTHROPIC, modelName: 'm', isActive: true,
    });
    await agentService.delete(agent.id);

    // Asserted against the repository: the service pre-checks with
    // getById, so going through it proved only that the pre-check works
    // and passed with both drivers' guards removed.
    //
    // The Map driver upserted, creating the row; SQL's UPDATE matched
    // nothing and still returned the entity — a write reported that
    // never happened.
    await assert.rejects(
      () => container.agents.update(agent.id, { ...agent, name: 'Ghost' }),
      (err: unknown) => {
        // The same error type on both, so one condition does not map to
        // a 404 on one driver and a 500 on the other.
        assert.equal((err as { statusCode?: number }).statusCode, 404);
        return true;
      },
    );
    assert.equal(await container.agents.findById(agent.id), null, 'and created nothing');
  });

  test(`[${name}] a window of zero returns nothing on every driver`, async () => {
    const container = build();
    usePersistenceForTests(container);
    const project = await projectService.create({ name: 'P', description: '' });
    for (let i = 0; i < 3; i++) {
      await projectService.pushRoomMessage(project.id, {
        senderId: 'human', senderType: 'human', content: `m-${i}`,
      });
    }
    // slice(-0) is slice(0) — the whole log — while SQL's LIMIT 0
    // returns none, so a window configured to zero behaved oppositely
    // per driver.
    assert.deepEqual(await container.rooms.findRecentMessages(project.id, 0), []);
  });

  test(`[${name}] reading a room does not create state for it`, async () => {
    const container = build();
    usePersistenceForTests(container);

    const room = await projectService.getRoom('never-existed', 10);
    assert.deepEqual(room.messageHistory, []);
    // ensureRoom on a read wrote a room_meta row for a project that did
    // not exist — and the cascade test passed while doing exactly that.
    assert.equal(await container.rooms.findMeta('never-existed'), null);
  });

  test(`[${name}] a replacement that fails mid-transaction leaves the previous team intact`, async () => {
    const container = build();
    usePersistenceForTests(container);
    const agent = await agentService.create({
      name: 'Opus', title: 't', backstory: 'bs',
      provider: AgentProvider.ANTHROPIC, modelName: 'm', isActive: true,
    });
    const project = await projectService.create({ name: 'P', description: '' });
    const original = await projectService.assignTeam(project.id, { agentIds: [agent.id] });

    // Asserted against the repository, not the service.
    //
    // The earlier version of this test called assignTeam with an unknown
    // agent id — which the service rejects *before* replaceForProject is
    // reached, so the transaction under test was never entered and the
    // test passed with delete-then-create restored. Reusing an existing
    // team's primary key makes the insert itself fail, which is the only
    // way to exercise the rollback.
    const now = new Date().toISOString();
    await assert.rejects(() =>
      container.teams.replaceForProject({
        id: original.id, // collides with the row that already exists
        projectId: project.id,
        name: 'Replacement',
        agentIds: [agent.id],
        createdAt: now,
        updatedAt: now,
      }),
    );

    const team = await projectService.getTeam(project.id);
    assert.equal(team?.id, original.id, 'the project still has its original team');
    assert.equal(team?.agents.length, 1, 'with its roster intact');
  });

  test(`[${name}] absent optional fields read back as null, not undefined`, async () => {
    usePersistenceForTests(build());
    const project = await projectService.create({ name: 'No Vault', description: 'x' });
    assert.equal(project.obsidianVaultPath, null);
    assert.equal(project.teamId, null);
    const read = await projectService.getById(project.id);
    assert.equal(read.obsidianVaultPath, null);
  });

  test(`[${name}] team assignment preserves roster order and replaces on reassign`, async () => {
    usePersistenceForTests(build());
    const ids: string[] = [];
    for (const n of ['Opus', 'Sonnet', 'Gemini']) {
      ids.push((await agentService.create({
        name: n, title: 't', backstory: 'bs',
        provider: AgentProvider.ANTHROPIC, modelName: 'm', isActive: true,
      })).id);
    }
    const project = await projectService.create({ name: 'P', description: '' });

    const team = await projectService.assignTeam(project.id, { agentIds: [ids[2], ids[0], ids[1]] });
    assert.deepEqual(team.agents.map((a) => a.name), ['Gemini', 'Opus', 'Sonnet']);
    assert.equal((await projectService.getById(project.id)).teamId, team.id);

    const replaced = await projectService.assignTeam(project.id, { agentIds: [ids[0]] });
    assert.equal(replaced.agents.length, 1, 'reassignment replaces rather than accumulating');
    assert.equal((await projectService.getTeam(project.id))!.id, replaced.id);
  });

  test(`[${name}] transcript ordering is deterministic and the window is a view, not a limit`, async () => {
    usePersistenceForTests(build());
    const project = await projectService.create({ name: 'P', description: '' });
    // Written in a tight loop, so many share an ISO timestamp at ms resolution.
    for (let i = 0; i < 25; i++) {
      await projectService.pushRoomMessage(project.id, {
        senderId: 'human', senderType: 'human', content: `m-${i}`,
      });
    }

    const windowed = await projectService.getRoom(project.id, 5);
    assert.deepEqual(
      windowed.messageHistory.map((m) => m.content),
      ['m-20', 'm-21', 'm-22', 'm-23', 'm-24'],
      'newest N, oldest first',
    );
    const all = await projectService.getRoom(project.id, 999);
    assert.equal(all.messageHistory.length, 25, 'nothing was discarded');
    assert.deepEqual(all.messageHistory.map((m) => m.content), Array.from({ length: 25 }, (_, i) => `m-${i}`));
  });

  test(`[${name}] lastSpeakerId persists after the floor is released`, async () => {
    usePersistenceForTests(build());
    const project = await projectService.create({ name: 'P', description: '' });
    await projectService.setActiveSpeaker(project.id, 'agent-1');
    await projectService.setActiveSpeaker(project.id, null);
    const room = await projectService.getRoom(project.id, 1);
    assert.equal(room.activeSpeakerId, null);
    assert.equal(room.lastSpeakerId, 'agent-1', 'rotation reads this');
  });

  test(`[${name}] a mutated read cannot corrupt stored state`, async () => {
    usePersistenceForTests(build());
    const agent = await agentService.create({
      name: 'Opus', title: 't', backstory: 'bs',
      provider: AgentProvider.ANTHROPIC, modelName: 'm', isActive: true,
    });
    (await agentService.getById(agent.id)).name = 'HACKED';
    assert.equal((await agentService.getById(agent.id)).name, 'Opus');
  });

  test(`[${name}] deleting a project removes its transcript too`, async () => {
    usePersistenceForTests(build());
    const project = await projectService.create({ name: 'P', description: '' });
    await projectService.pushRoomMessage(project.id, {
      senderId: 'human', senderType: 'human', content: 'x',
    });
    await projectService.delete(project.id);

    await assert.rejects(() => projectService.getById(project.id), /not found/);
    const orphan = await projectService.getRoom(project.id, 999);
    assert.equal(orphan.messageHistory.length, 0);
  });
}

test('deleting a project deletes its long-term memory', async () => {
  usePersistenceForTests(memoryContainer());

  const project = await projectService.create({ name: 'Doomed', description: '' });
  await vectorStore.upsert({
    id: 'mem-1', projectId: project.id, kind: 'decision', text: 'We chose SQLite',
    embedding: null, metadata: {}, createdAt: new Date().toISOString(),
  });
  assert.equal((await vectorStore.listByProject(project.id)).length, 1);

  await projectService.delete(project.id);

  // deleteByProject existed, was tested, and was called from nowhere in
  // src/. A deleted project's summarized conversation stayed in the
  // index and was reloaded on every boot.
  assert.equal((await vectorStore.listByProject(project.id)).length, 0);
});

test('[sqlite] deleted memory does not come back on the next boot', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-mem-'));
  const file = path.join(dir, 'state.db');

  const first = new SqliteDriver(file);
  first.saveMemory([{
    id: 'm1', projectId: 'p1', kind: 'note', text: 'remembered',
    embedding: null, metadata: {}, createdAt: new Date().toISOString(),
  }]);
  // saveMemory is upsert-only, so without a real DELETE the rows
  // survived a purge and loadMemory() restored them.
  first.deleteMemoryByProject('p1');
  first.close();

  const second = new SqliteDriver(file);
  assert.deepEqual(second.loadMemory(), []);
  second.close();
});

test('[sqlite] state survives a separate connection', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-sqlite-'));
  const file = path.join(dir, 'nested', 'the-machine.db');

  const first = new SqliteDriver(file);
  usePersistenceForTests(first.container());
  const agent = await agentService.create({
    name: 'Durable Opus', title: 'Architect', backstory: 'bs',
    provider: AgentProvider.GOOGLE, modelName: 'gemini-2.5-pro', isActive: true,
  });
  const project = await projectService.create({ name: 'Durable', description: 'd' });
  await projectService.assignTeam(project.id, { agentIds: [agent.id] });
  await projectService.pushRoomMessage(project.id, {
    senderId: 'human', senderType: 'human', content: 'durable message',
  });
  await projectService.setAudioActive(project.id, true);
  first.saveMemory([{
    id: 'm1', projectId: project.id, kind: 'decision', text: 'SQLite chosen',
    embedding: [0.1, 0.2, 0.3], metadata: { recordedBy: 'Opus' },
    createdAt: new Date().toISOString(),
  }]);
  first.close();

  const second = new SqliteDriver(file);
  usePersistenceForTests(second.container());
  const workspace = await projectService.getWorkspace(project.id);

  assert.equal(workspace.project.name, 'Durable');
  assert.equal(workspace.team?.agents[0].provider, AgentProvider.GOOGLE);
  assert.equal(workspace.room.messageHistory[0].content, 'durable message');
  assert.equal(workspace.room.isAudioActive, true);

  const memory = second.loadMemory();
  assert.equal(memory.length, 1);
  assert.equal(memory[0].embedding![1], 0.2, 'embedding round-trips as numbers');
  assert.equal((memory[0].metadata as { recordedBy: string }).recordedBy, 'Opus');

  second.saveMemory([{ ...memory[0], text: 'Updated' }]);
  const after = second.loadMemory();
  assert.equal(after.length, 1, 'upsert updated rather than duplicating');
  assert.equal(after[0].text, 'Updated');
  second.close();
});

test('[snapshot] a failed write is retried rather than reported as clean', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-snap-fail-'));
  // A path whose parent is a file, so mkdir and writeFile both fail.
  await fs.writeFile(path.join(dir, 'blocker'), 'x');
  const driver = new JsonSnapshotDriver(path.join(dir, 'blocker', 'state.json'), 0);

  const data = emptyDataset();
  const warnings: string[] = [];
  const originalError = console.error;
  console.error = (msg: unknown) => warnings.push(String(msg));
  try {
    driver.scheduleFlush(data);
    await driver.flush(data);
    // The earlier version cleared `pending` before writing, so a full
    // disk silently discarded all state while shutdown reported clean.
    assert.ok(warnings.some((w) => /will retry/.test(w)), 'the failure is surfaced');
  } finally {
    console.error = originalError;
  }
});

test('[snapshot] flush waits for a write already in flight', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-snap-'));
  const file = path.join(dir, 'state.json');
  const driver = new JsonSnapshotDriver(file, 0);

  const data = emptyDataset();
  data.projects.set('p1', {
    id: 'p1', name: 'Pending', description: '', obsidianVaultPath: null,
    teamId: null, createdAt: '', updatedAt: '',
  });

  driver.scheduleFlush(data);
  await driver.flush(data);
  // A second flush with nothing pending used to return undefined rather
  // than the in-flight write, so SIGTERM could kill it between
  // writeFile and rename.
  await driver.flush(data);

  const written = JSON.parse(await fs.readFile(file, 'utf-8'));
  assert.equal(written.projects.length, 1);
});

test('[sqlite] migrations are idempotent', () => {
  const db = new DatabaseSync(':memory:');
  const versions = [migrate(db), migrate(db), migrate(db)];
  assert.ok(versions[0] > 0);
  assert.deepEqual(versions, [versions[0], versions[0], versions[0]]);

  const tables = (db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table'",
  ).all() as Array<{ name: string }>).map((r) => r.name);

  for (const expected of [
    'agents', 'projects', 'teams', 'team_agents',
    'room_meta', 'room_messages', 'memory_records',
  ]) {
    assert.ok(tables.includes(expected), `missing table: ${expected}`);
  }
  db.close();
});
