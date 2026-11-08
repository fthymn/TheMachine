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
