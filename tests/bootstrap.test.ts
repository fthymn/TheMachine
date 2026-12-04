import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/**
 * The boot sequence, exercised end to end.
 *
 * `npm install` cannot run in this environment, so the Express listener
 * itself is never started and this suite does not pretend otherwise.
 * What it does cover is every step `server.ts` performs before and after
 * the listener — auth validation, persistence init, migrations, seeding,
 * tool registration, memory restore, floor release, shutdown flush — in
 * the same order, against a real SQLite file on disk.
 *
 * That ordering has already been a real source of bugs (the seeder runs
 * immediately while services resolve repositories lazily), so it is
 * worth a test even without the HTTP layer.
 */

async function tempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/** Restores process.env to whatever it was before a test touched it. */
const ENV_KEYS = [
  'API_TOKEN', 'ALLOW_UNAUTHENTICATED', 'NODE_ENV', 'STORAGE_DRIVER',
  'STORAGE_SQLITE_PATH', 'STORAGE_SNAPSHOT_PATH', 'MCP_CONFIG_PATH',
  'VAULT_BASE_DIR', 'MEMORY_ENABLED', 'SPEECH_ENABLED', 'STT_ENABLED',
];
const ORIGINAL_ENV: Record<string, string | undefined> = Object.fromEntries(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);

function restoreEnv(): void {
  // Without this, test 2 setting NODE_ENV=staging left it set for tests
  // 3 and 4 — which happened to be harmless and would not stay that way.
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/**
 * Re-imports the modules that read env at import time.
 *
 * The list has to include every module that *holds* a reference to the
 * env object, not only the ones that read a value from it — otherwise a
 * stale module keeps the previous configuration and the test silently
 * exercises the wrong thing. That is how this helper first reported an
 * empty MCP status: mcp.manager was still holding the old env.
 *
 * It is deliberately broad for the same reason: a module left out keeps
 * a reference to the previous graph, so `memoryService` would hold the
 * old `vectorStore` while `repositories` was rebuilt. These tests also
 * disable memory and speech, which keeps the blast radius small, but the
 * list is the actual guarantee.
 */
function freshModules(env: Record<string, string | undefined>) {
  restoreEnv();
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  for (const id of [
    '../src/config/env',
    '../src/repositories',
    '../src/middleware/auth',
    '../src/data/seed',
    '../src/tools/bootstrap-tools',
    '../src/tools/tool.registry',
    '../src/memory/memory.store',
    '../src/services/project.service',
    '../src/services/agent.service',
    '../src/vault/vault.provider',
    '../src/mcp/mcp.manager',
    '../src/mcp/mcp.client',
    '../src/memory/memory.service',
    '../src/memory/ollama.embeddings',
    '../src/services/orchestrator.service',
    '../src/vault/vault.service',
    '../src/vault/vault.tools',
    '../src/events/room-events',
    '../src/speech/speech.service',
    '../src/speech/stt.service',
    '../src/middleware/request-context',
  ]) {
    delete require.cache[require.resolve(id)];
  }

  /* eslint-disable @typescript-eslint/no-require-imports */
  return {
    auth: require('../src/middleware/auth'),
    repositories: require('../src/repositories'),
    seed: require('../src/data/seed'),
    tools: require('../src/tools/bootstrap-tools'),
    registry: require('../src/tools/tool.registry'),
    projects: require('../src/services/project.service'),
    speech: require('../src/speech/speech.service'),
  };
}

test('a full boot seeds a usable roster and survives a restart', async () => {
  const dataDir = await tempDir('tm-boot-');
  const dbPath = path.join(dataDir, 'the-machine.db');
  const quiet = silenceLogs();

  try {
    const first = freshModules({
      API_TOKEN: 'a-sufficiently-long-token',
      ALLOW_UNAUTHENTICATED: undefined,
      STORAGE_DRIVER: 'sqlite',
      STORAGE_SQLITE_PATH: dbPath,
      MCP_CONFIG_PATH: path.join(dataDir, 'no-such-mcp-config.json'),
      VAULT_BASE_DIR: undefined,
      MEMORY_ENABLED: 'false',
      SPEECH_ENABLED: 'false',
    });

    // The same order as server.ts.
    assert.doesNotThrow(() => first.auth.assertAuthConfigured());
    await first.repositories.initPersistence();
    await first.seed.seedDatabase();
    await first.tools.bootstrapTools();

    const projects = await first.projects.projectService.getAll();
    assert.equal(projects.length, 1, 'the seed ran');

    const workspace = await first.projects.projectService.getWorkspace(projects[0].id);
    assert.equal(workspace.team?.agents.length, 4, 'the roster is assembled');
    assert.deepEqual(
      workspace.team?.agents.map((a: { title: string }) => a.title),
      ['Software Architect', 'Lead Developer', 'QA Tester', 'Product Manager'],
      'roster order is preserved, because turn-taking depends on it',
    );
    assert.ok(
      workspace.team?.agents.every((a: { modelName: string }) => a.modelName.length > 0),
      'every agent has a model name',
    );
    assert.ok(workspace.room.messageHistory.length >= 1, 'the room was initialized');

    // Vault tools register even with no VAULT_BASE_DIR; they refuse at
    // call time rather than vanishing, so the model gets a reason.
    const toolNames = first.registry.toolRegistry.definitions().map((t: { name: string }) => t.name);
    assert.ok(toolNames.includes('vault_read'), `tools registered: ${toolNames.join(', ')}`);

    await first.repositories.shutdownPersistence();

    // --- restart ---
    const second = freshModules({
      API_TOKEN: 'a-sufficiently-long-token',
      STORAGE_DRIVER: 'sqlite',
      STORAGE_SQLITE_PATH: dbPath,
      MCP_CONFIG_PATH: path.join(dataDir, 'no-such-mcp-config.json'),
      MEMORY_ENABLED: 'false',
      SPEECH_ENABLED: 'false',
    });

    await second.repositories.initPersistence();
    await second.seed.seedDatabase();

    const after = await second.projects.projectService.getAll();
    // Re-seeding on a durable driver would duplicate the roster on every
    // restart, which is the whole reason the guard exists.
    assert.equal(after.length, 1, 'the seed did not run twice');
    const agents = await require('../src/services/agent.service').agentService.getAll();
    assert.equal(agents.length, 4, 'and did not duplicate the agents');

    await second.repositories.shutdownPersistence();
  } finally {
    quiet.restore();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('boot refuses to start without a token', async () => {
  const quiet = silenceLogs();
  try {
    const mods = freshModules({
      API_TOKEN: undefined,
      ALLOW_UNAUTHENTICATED: undefined,
      NODE_ENV: 'staging',
    });
    // The check runs before anything binds a port, so a misconfigured
    // deployment fails at startup rather than serving an open API.
    assert.throws(() => mods.auth.assertAuthConfigured(), /Refusing to start/);
  } finally {
    quiet.restore();
  }
});

test('an unreachable MCP server does not stop the boot', async () => {
  const dataDir = await tempDir('tm-boot-mcp-');
  const quiet = silenceLogs();

  try {
    const configPath = path.join(dataDir, 'mcp.config.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({
        mcpServers: { broken: { command: process.execPath, args: ['-e', 'process.exit(1)'] } },
      }),
    );

    const mods = freshModules({
      API_TOKEN: 'a-sufficiently-long-token',
      STORAGE_DRIVER: 'memory',
      MCP_CONFIG_PATH: configPath,
      MEMORY_ENABLED: 'false',
      SPEECH_ENABLED: 'false',
    });

    await mods.repositories.initPersistence();
    await mods.seed.seedDatabase();
    // Borrowing capabilities from other processes means they are other
    // processes: one being absent or crashed must leave the room running
    // with whatever did connect.
    await assert.doesNotReject(() => mods.tools.bootstrapTools());

    const { mcpManager } = require('../src/mcp/mcp.manager');
    const status = mcpManager.status() as Array<{ name: string; connected: boolean; error: string | null }>;
    assert.equal(status.length, 1, `the configured server was read: ${JSON.stringify(status)}`);
    assert.equal(status[0].connected, false);
    assert.ok(status[0].error, 'the failure is reported, not swallowed');
  } finally {
    quiet.restore();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('shutdown releases every room floor', async () => {
  const quiet = silenceLogs();
  try {
    const mods = freshModules({
      API_TOKEN: 'a-sufficiently-long-token',
      STORAGE_DRIVER: 'memory',
      MEMORY_ENABLED: 'false',
      SPEECH_ENABLED: 'false',
    });
    await mods.repositories.initPersistence();

    const { projectService, releaseAllFloors } = mods.projects;
    const project = await projectService.create({ name: 'Interrupted', description: '' });
    await projectService.setActiveSpeaker(project.id, 'agent-mid-turn');
    assert.equal((await projectService.getRoom(project.id, 0)).activeSpeakerId, 'agent-mid-turn');

    // A dispatch cut by exit left the floor held, and nothing on the
    // next boot ever cleared it — the room reported an agent speaking
    // forever.
    await releaseAllFloors();
    assert.equal((await projectService.getRoom(project.id, 0)).activeSpeakerId, null);
    assert.equal(
      (await projectService.getRoom(project.id, 0)).lastSpeakerId,
      'agent-mid-turn',
      'rotation state is kept, so the next dispatch moves on rather than retrying',
    );
  } finally {
    quiet.restore();
  }
});

/** Boot is deliberately chatty; the suite should not be. */
function silenceLogs(): { restore: () => void } {
  const log = console.log;
  const warn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  return {
    restore: () => {
      console.log = log;
      console.warn = warn;
    },
  };
}

test('the environment is left as it was found', () => {
  // Guards the helper itself: a leaked NODE_ENV or STORAGE_DRIVER would
  // silently reconfigure whatever ran next.
  restoreEnv();
  for (const key of ENV_KEYS) {
    assert.equal(process.env[key], ORIGINAL_ENV[key], key);
  }
});

test('a project is gone from the API the moment it is deleted', async () => {
  const dataDir = await tempDir('tm-del-order-');
  const quiet = silenceLogs();

  try {
    const mods = freshModules({
      API_TOKEN: 'a-sufficiently-long-token',
      ALLOW_UNAUTHENTICATED: undefined,
      STORAGE_DRIVER: 'memory',
      MCP_CONFIG_PATH: path.join(dataDir, 'none.json'),
      VAULT_BASE_DIR: undefined,
      MEMORY_ENABLED: 'false',
      SPEECH_ENABLED: 'false',
    });
    await mods.repositories.initPersistence();

    const project = await mods.projects.projectService.create({
      name: 'Doomed',
      description: 'deleted once, cleanly',
    });

    // A clean delete makes the project unavailable whichever order the
    // steps run in, so that is only the baseline.
    const clean = await mods.projects.projectService.create({
      name: 'Clean',
      description: 'deleted without incident',
    });
    await mods.projects.projectService.delete(clean.id);
    await assert.rejects(
      () => mods.projects.projectService.getById(clean.id),
      /not found/i,
    );
    // And a second delete is a 404, not a silent success: the resume
    // branch must not make deletion idempotent for ever.
    await assert.rejects(() => mods.projects.projectService.delete(clean.id), /not found/i);

    // THE ORDERING CLAIM, which only an interrupted delete can show.
    //
    // With the row removed LAST, a failure in any earlier step left a
    // project the API still served: `getById` succeeded, so it could be
    // dispatched into and streamed from while its team and room were
    // already gone. "Deleted but still answering" is the worse of the two
    // failure modes, and a clean delete cannot distinguish the orders at
    // all — the first version of this test did exactly that and passed
    // with the row moved back to last.
    await mods.projects.projectService.ensureRoom(project.id);
    const rooms = mods.repositories.repos().rooms;
    const realDeleteRoom = rooms.deleteRoom.bind(rooms);
    (rooms as { deleteRoom: typeof rooms.deleteRoom }).deleteRoom = async () => {
      throw new Error('SQLITE_BUSY: database is locked');
    };

    try {
      await assert.rejects(
        () => mods.projects.projectService.delete(project.id),
        /SQLITE_BUSY/,
      );
      await assert.rejects(
        () => mods.projects.projectService.getById(project.id),
        /not found/i,
        'an interrupted delete must still have taken the project out of the API',
      );
    } finally {
      (rooms as { deleteRoom: typeof rooms.deleteRoom }).deleteRoom = realDeleteRoom;
    }

    await mods.repositories.shutdownPersistence();
  } finally {
    quiet.restore();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('a delete interrupted after the row is removed can still be finished', async () => {
  const dataDir = await tempDir('tm-del-resume-');
  const quiet = silenceLogs();

  try {
    const mods = freshModules({
      API_TOKEN: 'a-sufficiently-long-token',
      ALLOW_UNAUTHENTICATED: undefined,
      STORAGE_DRIVER: 'memory',
      MCP_CONFIG_PATH: path.join(dataDir, 'none.json'),
      VAULT_BASE_DIR: undefined,
      MEMORY_ENABLED: 'false',
      SPEECH_ENABLED: 'false',
    });
    await mods.repositories.initPersistence();
    // The roster has to exist before a team can be assigned; the memory
    // driver starts empty.
    await mods.seed.seedDatabase();

    const agents = await mods.repositories.repos().agents.findAll();
    assert.ok(agents.length > 0, 'the fixture needs a seeded roster');
    const project = await mods.projects.projectService.create({
      name: 'Interrupted',
      description: 'its delete will fail halfway',
    });
    await mods.projects.projectService.assignTeam(project.id, {
      agentIds: [agents[0].id],
    });
    await mods.projects.projectService.ensureRoom(project.id);

    // Reordering ALONE is worse than the bug it fixes, and this is why.
    //
    // Once the row is gone, `getById` cannot find the project — so an
    // interrupted delete could not be retried: every attempt after the
    // first answered 404 while the team, the room and the memory records
    // stayed where they were. The resume branch exists for exactly this
    // state, and it is reached by failing the step after the row removal.
    const rooms = mods.repositories.repos().rooms;
    const realDeleteRoom = rooms.deleteRoom.bind(rooms);
    let failures = 0;
    (rooms as { deleteRoom: typeof rooms.deleteRoom }).deleteRoom = async (id: string) => {
      if (failures++ === 0) throw new Error('SQLITE_BUSY: database is locked');
      return realDeleteRoom(id);
    };

    await assert.rejects(
      () => mods.projects.projectService.delete(project.id),
      /SQLITE_BUSY/,
      'the first attempt must surface the failure rather than report success',
    );

    // The row is already gone, which is the whole difficulty.
    assert.equal(await mods.repositories.repos().projects.findById(project.id), null);
    // The failing step is the room removal, so the ROOM is the residue
    // here — the team was already gone when it threw. Which store is
    // left depends on where the interruption lands, which is exactly why
    // the resume branch asks all of them rather than one.
    assert.ok(
      await mods.repositories.repos().rooms.findMeta(project.id),
      'the room is the residue a retry has to find',
    );

    // The retry must FINISH the delete, not answer 404.
    await assert.doesNotReject(
      () => mods.projects.projectService.delete(project.id),
      'a delete interrupted after the row removal must be finishable',
    );
    assert.equal(
      await mods.repositories.repos().rooms.findMeta(project.id),
      null,
      'the retry must actually remove the leftovers',
    );
    assert.equal(await mods.repositories.repos().teams.findByProjectId(project.id), null);

    // And once there is genuinely nothing left, it is a 404 again.
    await assert.rejects(
      () => mods.projects.projectService.delete(project.id),
      /not found/i,
    );

    await mods.repositories.shutdownPersistence();
  } finally {
    quiet.restore();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('memory records left behind are enough to resume a delete', async () => {
  const dataDir = await tempDir('tm-del-memory-');
  const quiet = silenceLogs();

  try {
    const mods = freshModules({
      API_TOKEN: 'a-sufficiently-long-token',
      ALLOW_UNAUTHENTICATED: undefined,
      STORAGE_DRIVER: 'memory',
      MCP_CONFIG_PATH: path.join(dataDir, 'none.json'),
      VAULT_BASE_DIR: undefined,
      MEMORY_ENABLED: 'false',
      SPEECH_ENABLED: 'false',
    });
    await mods.repositories.initPersistence();

    const project = await mods.projects.projectService.create({
      name: 'Remembered',
      description: 'its memory outlives its row',
    });

    // The case the resume branch's memory probe exists for, and the one
    // the other resume test cannot reach.
    //
    // That test interrupts the ROOM removal, so the room is the residue
    // and the memory probe never decides anything — measured, a probe
    // hardwired to `false` left the whole suite green, which is the same
    // gap round 21 of the original history found in the shipped code.
    // Here the memory removal itself is the step that fails, so by then
    // the row, the team and the room are all gone and the records are the
    // ONLY evidence that a delete was ever started.
    const { vectorStore } = require('../src/memory/memory.store') as {
      vectorStore: {
        upsert: (r: Record<string, unknown>) => Promise<unknown>;
        listByProject: (id: string) => Promise<unknown[]>;
      };
    };
    await vectorStore.upsert({
      id: 'mem-1',
      projectId: project.id,
      kind: 'summary',
      content: 'the team agreed to ship on Friday',
      embedding: [0.1, 0.2, 0.3],
      recordedBy: 'summarizer',
      createdAt: new Date().toISOString(),
    });
    assert.equal((await vectorStore.listByProject(project.id)).length, 1);

    const repositories = mods.repositories as { deleteProjectMemory: unknown };
    const realDelete = repositories.deleteProjectMemory;
    let attempts = 0;
    // The module's own export is replaced, which is what the service
    // calls — a re-required copy would be a different function and the
    // test would pass while nothing was wired.
    (repositories as { deleteProjectMemory: unknown }).deleteProjectMemory = async (
      id: string,
    ) => {
      if (attempts++ === 0) throw new Error('SQLITE_BUSY: database is locked');
      return (realDelete as (i: string) => Promise<void>)(id);
    };

    try {
      await assert.rejects(
        () => mods.projects.projectService.delete(project.id),
        /SQLITE_BUSY/,
      );
    } finally {
      (repositories as { deleteProjectMemory: unknown }).deleteProjectMemory = realDelete;
    }

    // Row, team and room are gone; only the records remain.
    assert.equal(await mods.repositories.repos().projects.findById(project.id), null);
    assert.equal(await mods.repositories.repos().rooms.findMeta(project.id), null);
    assert.equal(
      (await vectorStore.listByProject(project.id)).length,
      1,
      'the fixture must leave the records as the only residue',
    );

    await assert.doesNotReject(
      () => mods.projects.projectService.delete(project.id),
      'memory records alone must be enough to resume the delete',
    );
    assert.equal(
      (await vectorStore.listByProject(project.id)).length,
      0,
      'the retry must actually remove the records',
    );

    await mods.repositories.shutdownPersistence();
  } finally {
    quiet.restore();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('cached audio alone is enough to resume a delete, and an unlistable cache is not "nothing"', async () => {
  const dataDir = await tempDir('tm-del-audio-');
  const cacheDir = path.join(dataDir, 'speech-cache');
  await fs.mkdir(cacheDir, { recursive: true });
  const quiet = silenceLogs();
  const realReaddir = fs.readdir;

  try {
    const mods = freshModules({
      API_TOKEN: 'a-sufficiently-long-token',
      ALLOW_UNAUTHENTICATED: undefined,
      STORAGE_DRIVER: 'memory',
      MCP_CONFIG_PATH: path.join(dataDir, 'none.json'),
      VAULT_BASE_DIR: undefined,
      MEMORY_ENABLED: 'false',
      SPEECH_ENABLED: 'false',
      SPEECH_CACHE_DIR: cacheDir,
      SPEECH_CACHE_MAX_BYTES: '0',
    });
    await mods.repositories.initPersistence();

    const project = await mods.projects.projectService.create({
      name: 'Voiced',
      description: 'its audio outlives its row',
    });

    // A clip of this project, named the way the service names them: the
    // scope prefix is what makes a project's audio findable without a
    // second index. The prefix is computed here rather than imported,
    // which is duplication in the FIXTURE — every assertion below goes
    // through the real service.
    const { createHash } = require('node:crypto') as typeof import('node:crypto');
    const prefix = createHash('sha256').update(project.id, 'utf-8').digest('hex').slice(0, 16);
    const clip = path.join(cacheDir, `${prefix}${'c'.repeat(24)}.mp3`);
    await fs.writeFile(clip, Buffer.from('audio of a doomed project'));

    // Interrupt the delete AFTER the row is gone, so the clip is the only
    // residue: no team, no room, no memory records, no project row.
    const speech = mods.speech as { deleteProjectSpeech: unknown };
    const realDelete = speech.deleteProjectSpeech;
    let attempts = 0;
    (speech as { deleteProjectSpeech: unknown }).deleteProjectSpeech = async (id: string) => {
      if (attempts++ === 0) throw new Error('EPERM: operation not permitted');
      return (realDelete as (i: string) => Promise<void>)(id);
    };

    try {
      await assert.rejects(() => mods.projects.projectService.delete(project.id), /EPERM/);
    } finally {
      (speech as { deleteProjectSpeech: unknown }).deleteProjectSpeech = realDelete;
    }

    assert.equal(await mods.repositories.repos().projects.findById(project.id), null);
    assert.equal(
      await mods.speech.projectSpeechResidue(project.id),
      true,
      'a clip on disk must be visible to the resume chain',
    );

    await assert.doesNotReject(
      () => mods.projects.projectService.delete(project.id),
      'cached audio alone must be enough to resume the delete',
    );
    assert.deepEqual(await fs.readdir(cacheDir), []);

    // And the mirror: a cache directory that cannot be LISTED is not
    // evidence of nothing. Answering `false` there is what turned one
    // EACCES into a project that reported 404 for ever with its audio
    // still on disk — so the probe answers `true` when it cannot tell,
    // and the delete surfaces the listing failure instead of a 404.
    const second = await mods.projects.projectService.create({
      name: 'Unreadable',
      description: 'its cache cannot be listed',
    });
    await mods.projects.projectService.delete(second.id); // clean, nothing left

    (fs as { readdir: typeof fs.readdir }).readdir = (async (target: string, ...rest: unknown[]) => {
      if (path.resolve(String(target)) === path.resolve(cacheDir)) {
        const err = new Error('EACCES: permission denied') as Error & { code: string };
        err.code = 'EACCES';
        throw err;
      }
      return (realReaddir as (t: string, ...r: unknown[]) => Promise<unknown>)(target, ...rest);
    }) as typeof fs.readdir;

    try {
      assert.equal(
        await mods.speech.projectSpeechResidue(second.id),
        true,
        'a directory that cannot be listed must not be reported as empty',
      );
      await assert.rejects(
        () => mods.projects.projectService.delete(second.id),
        /Could not delete/,
        'an unlistable cache must surface as a failure, not as a 404',
      );
    } finally {
      (fs as { readdir: typeof fs.readdir }).readdir = realReaddir;
    }

    await mods.repositories.shutdownPersistence();
  } finally {
    (fs as { readdir: typeof fs.readdir }).readdir = realReaddir;
    quiet.restore();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
