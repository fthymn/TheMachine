import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { AgentProvider } from '../src/models';
import { RepositoryContainer } from '../src/repositories/repository.types';
import { usePersistenceForTests } from '../src/repositories';
import { SqliteDriver } from '../src/repositories/sqlite/sqlite.driver';
import { migrate } from '../src/repositories/sqlite/schema';
import {
  MemoryAgentRepository, MemoryProjectRepository, MemoryRoomRepository,
  MemoryTeamRepository, emptyDataset,
} from '../src/repositories/memory/memory.repositories';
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
const DRIVERS: Array<[string, () => RepositoryContainer]> = [
  ['memory', memoryContainer],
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

  test(`[${name}] findByIds preserves caller order and reports gaps`, async () => {
    usePersistenceForTests(build());
    const ids: string[] = [];
    for (const n of ['A', 'B', 'C']) {
      ids.push((await agentService.create({
        name: n, title: 't', backstory: 'bs',
        provider: AgentProvider.ANTHROPIC, modelName: 'm', isActive: true,
      })).id);
    }
    const found = await agentService.getManyByIds([ids[2], ids[0]]);
    assert.deepEqual(found.map((a) => a.name), ['C', 'A'], 'roster order drives turn-taking');
    await assert.rejects(() => agentService.getManyByIds([ids[0], 'missing']), /missing/);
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

test('[sqlite] state survives a separate connection', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-sqlite-'));
  const file = path.join(dir, 'nested', 'the-machine.db');

  const first = new SqliteDriver(file);
  usePersistenceForTests(first.container());
  const agent = await agentService.create({
    name: 'Durable Opus', title: 'Architect', backstory: 'bs',
    provider: AgentProvider.GOOGLE, modelName: 'gemini-2.5-pro', isActive: true,
  });
  const project = await projectService.create({
    name: 'Durable', description: 'd', obsidianVaultPath: '/vault',
  });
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
  assert.equal(workspace.project.obsidianVaultPath, '/vault');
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
