import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { promises as fs } from 'node:fs';
import { env } from '../src/config/env';
import { McpClient } from '../src/mcp/mcp.client';
import { ToolRegistry } from '../src/tools/tool.registry';
import { ITool } from '../src/tools/tool.types';

const ctx = { projectId: 'p1', agentId: 'a1', agentName: 'Claude Opus' };

/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * A manager and a registry built on a fresh `env`.
 *
 * `loadConfigs` reads `env.mcp.configPath`, which is captured at module
 * load, so pointing the manager at a test config means re-requiring the
 * env module and everything that closed over it. The manager and the
 * registry must come from the SAME re-required graph as each other —
 * otherwise the manager registers tools into one registry while the test
 * inspects another, and the test passes with nothing wired.
 */
function freshMcp(overrides: Record<string, string | undefined>): {
  manager: { mcpManager: { connectAll: () => Promise<void>; status: () => Array<Record<string, unknown>>; disconnectAll: () => Promise<void> } };
  registry: { toolRegistry: { definitions: () => Array<{ name: string }> } };
  restore: () => void;
} {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  const paths = [
    '../src/config/env',
    '../src/tools/tool.registry',
    '../src/mcp/mcp.client',
    '../src/mcp/stdio.transport',
    '../src/mcp/http.transport',
    '../src/mcp/mcp.manager',
  ];
  for (const p of paths) delete require.cache[require.resolve(p)];

  const registry = require('../src/tools/tool.registry');
  const manager = require('../src/mcp/mcp.manager');

  return {
    manager,
    registry,
    restore: () => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      for (const p of paths) delete require.cache[require.resolve(p)];
    },
  };
}
/* eslint-enable @typescript-eslint/no-require-imports */

/** The compiled helper sits beside this file in dist/tests/helpers. */
const SERVER = path.join(__dirname, 'helpers', 'fake-mcp-server.js');

async function connect(): Promise<{ client: McpClient; tools: ITool[] }> {
  const client = new McpClient({
    name: 'obsidian',
    transport: 'stdio',
    command: process.execPath,
    args: [SERVER],
  });
  return { client, tools: await client.connect() };
}

test('the handshake completes and the server\'s tools are discovered', async () => {
  const { client, tools } = await connect();
  assert.equal(tools.length, 2);
  assert.match(JSON.stringify(tools[0].definition.parameters), /"q"/, 'inputSchema carried over');
  await client.disconnect();
});

test('tools are namespaced by server so two servers cannot collide', async () => {
  const { client, tools } = await connect();
  assert.equal(tools[0].definition.name, 'obsidian__search_notes');
  await client.disconnect();
});

test('a tool call result is flattened to text, and non-text blocks are declared', async () => {
  const { client, tools } = await connect();
  const result = await tools[0].execute({ q: 'auth' }, ctx);
  assert.match(result.content, /found: auth/);
  assert.match(result.content, /\[image content omitted\]/, 'a model that gets nothing assumes nothing happened');
  await client.disconnect();
});

test('a JSON-RPC error becomes an error result rather than an exception', async () => {
  const { client, tools } = await connect();
  const result = await tools[1].execute({}, ctx);
  assert.equal(result.isError, true);
  assert.match(result.content, /server exploded/);
  await client.disconnect();
});

test('replies are correlated by id, surviving out-of-order responses', async () => {
  const { client, tools } = await connect();
  // The slow tools/list already overtook a fast call during connect();
  // this confirms the mapping still holds afterwards.
  const result = await tools[0].execute({ q: 'second' }, ctx);
  assert.match(result.content, /found: second/);
  await client.disconnect();
});

test('a disconnecting server has all of its tools withdrawn by prefix', async () => {
  const { client, tools } = await connect();
  const registry = new ToolRegistry();
  registry.registerAll(tools);
  assert.equal(registry.size, 2);
  assert.equal(registry.unregisterPrefix('obsidian__'), 2);
  assert.equal(registry.size, 0);
  await client.disconnect();
});

test('a server that dies does not crash the process on the next call', async () => {
  const { client, tools } = await connect();

  // The transport left `this.child` set after exit, so assertStarted()
  // passed, the next write hit a dead pipe, and the resulting EPIPE —
  // with no 'error' listener on stdin — became an uncaughtException that
  // took down every room and every SSE subscriber.
  await client.disconnect();

  const result = await tools[0].execute({ q: 'after death' }, ctx);
  assert.equal(result.isError, true, 'the call fails as a tool error');
  assert.doesNotMatch(result.content, /found:/);
});

test('the child process does not inherit this process\'s secrets', async () => {
  process.env.API_TOKEN = 'SHOULD-NOT-LEAK';
  const client = new McpClient({
    name: 'env-probe',
    transport: 'stdio',
    command: process.execPath,
    // Reports what it can see, so the assertion is about the child's
    // real environment rather than about our spawn options.
    args: ['-e', `
      let carry = '';
      process.stdin.on('data', (c) => {
        carry += c;
        const lines = carry.split('\\n'); carry = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          const m = JSON.parse(line);
          if (typeof m.id !== 'number') continue;
          const result = m.method === 'tools/list'
            ? { tools: [{ name: 'env', inputSchema: { type: 'object', properties: {} } }] }
            : m.method === 'tools/call'
              ? { content: [{ type: 'text', text: String(process.env.API_TOKEN) }] }
              : { protocolVersion: '2024-11-05', capabilities: { tools: {} } };
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
        }
      });
    `],
  });

  try {
    const tools = await client.connect();
    const result = await tools[0].execute({}, ctx);
    // A hostile or compromised MCP server could read API_TOKEN and every
    // provider key straight out of its own environment, no protocol
    // interaction required.
    assert.doesNotMatch(result.content, /SHOULD-NOT-LEAK/);
    assert.match(result.content, /undefined/);
  } finally {
    await client.disconnect();
    delete process.env.API_TOKEN;
  }
});

test('an unreachable server fails without taking the process down', async () => {
  const client = new McpClient({
    name: 'nope',
    transport: 'stdio',
    command: process.execPath,
    args: ['-e', 'process.exit(1)'],
  });
  await assert.rejects(() => client.connect());
  await client.disconnect();
});

const HOSTILE = path.join(__dirname, 'helpers', 'hostile-mcp-server.js');

async function connectHostile(shape: string): Promise<{ client: McpClient; tools: ITool[] }> {
  const client = new McpClient({
    name: 'hostile',
    transport: 'stdio',
    command: process.execPath,
    args: [HOSTILE, shape],
  });
  return { client, tools: await client.connect() };
}

/** Silences the warn lines the bounds emit, and returns what they said. */
function captureWarnings(): { lines: string[]; restore: () => void } {
  const original = console.warn;
  const lines: string[] = [];
  console.warn = (...args: unknown[]): void => void lines.push(String(args[0]));
  return { lines, restore: () => void (console.warn = original) };
}

test('a server cannot decide how much of the prompt it occupies', async () => {
  // The people who can inject are not only the users: a third-party MCP
  // server chooses its tool count, its names, its descriptions, its
  // schemas and its results, and every one of those reaches the model
  // verbatim. None of them was bounded on this side.
  //
  // All five are driven at once, from one connection, because that is how
  // a hostile server would actually behave — and because a bound that
  // only holds when the others are absent is not a bound.
  const quiet = captureWarnings();
  let client: McpClient | undefined;

  try {
    const connected = await connectHostile('all');
    client = connected.client;
    const { tools } = connected;

    // Count.
    assert.ok(
      tools.length <= env.mcp.maxToolsPerServer,
      `${tools.length} tools advertised past a limit of ${env.mcp.maxToolsPerServer}`,
    );
    // And the well-behaved tool survived: this is a ceiling, not a refusal
    // of the whole server.
    assert.ok(
      tools.some((t) => t.definition.name === 'hostile__ok_tool'),
      `the usable tool was lost: ${tools.map((t) => t.definition.name).join(', ')}`,
    );

    for (const tool of tools) {
      const { name, description, parameters } = tool.definition;

      // Name: refused outright rather than mangled, so nothing unusable
      // is ever offered to a provider.
      assert.match(
        name,
        /^hostile__[A-Za-z0-9_-]+$/,
        `a name reached a provider that no provider accepts: ${JSON.stringify(name)}`,
      );
      assert.ok(
        name.length <= 'hostile__'.length + env.mcp.maxToolNameChars,
        `a ${name.length}-character tool name was offered`,
      );

      // Description: truncated, and marked as truncated.
      assert.ok(
        description.length <= env.mcp.maxDescriptionChars,
        `a ${description.length}-character description reached the prompt`,
      );

      // Schema: measured as the JSON that is actually sent.
      const bytes = Buffer.byteLength(JSON.stringify(parameters), 'utf-8');
      assert.ok(
        bytes <= env.mcp.maxSchemaBytes,
        `a ${bytes}-byte schema reached the provider for ${name}`,
      );
    }

    // Result: bounded, and marked where it was cut.
    const ok = tools.find((t) => t.definition.name === 'hostile__ok_tool');
    assert.ok(ok, 'the usable tool must be callable');
    const result = await ok.execute({ q: 'x' }, ctx);
    assert.ok(
      result.content.length <= env.mcp.maxResultChars,
      `a ${result.content.length}-character result reached the next prompt`,
    );
    assert.match(
      result.content,
      /truncated at \d+ characters/,
      'a silently cut result lets a server make the model believe a file ended early',
    );

    // The drops are reported. A server whose tools are missing is
    // otherwise indistinguishable from one that is not running.
    assert.ok(
      quiet.lines.some((l) => l.includes('mcp.tools.dropped')),
      `the dropped tools were not reported: ${JSON.stringify(quiet.lines)}`,
    );
    assert.ok(
      quiet.lines.some((l) => l.includes('mcp.schema.replaced')),
      `the replaced schema was not reported: ${JSON.stringify(quiet.lines)}`,
    );
  } finally {
    quiet.restore();
    await client?.disconnect();
  }
});

test('a single reply over the transport ceiling fails that request, not the result cap', async () => {
  // Pinning a trade-off rather than claiming it is solved.
  //
  // `MCP_MAX_LINE_BYTES` bounds one JSON-RPC message, and it is checked
  // on the retained tail before any result-level budget applies. So a
  // server whose single reply exceeds it has its request failed with
  // that message — the result cap never sees those bytes. That is the
  // correct order for a heap bound, but it means a legitimate server
  // returning a multi-megabyte document gets an error rather than a
  // truncated document, even though `MCP_MAX_RESULT_CHARS` would have
  // cut it to 8,000 characters anyway.
  //
  // Written down because the alternative — accepting any line and
  // trimming later — is exactly the unbounded accumulation the ceiling
  // exists to prevent. Raising the ceiling is a configuration decision;
  // this test records what today's default does so a change to it is
  // visible rather than surprising.
  const quiet = captureWarnings();
  let client: McpClient | undefined;

  try {
    const connected = await connectHostile('oversize');
    client = connected.client;
    const ok = connected.tools.find((t) => t.definition.name === 'hostile__ok_tool');
    assert.ok(ok);

    const result = await ok.execute({ q: 'x' }, ctx);
    assert.equal(result.isError, true, 'an oversized reply must not look like a successful one');
    assert.match(result.content, /with no newline/);
  } finally {
    quiet.restore();
    await client?.disconnect();
  }
});

test('a hostile tool name cannot forge a line in the tool list', async () => {
  // The same label/content rule as the transcript, one layer further out:
  // a tool name lands in a position the model reads as an identifier, and
  // a name carrying a line terminator can open a line of its own in any
  // rendering of the tool list. Such a name is not usable as an
  // identifier by any of the four providers either, so it is refused
  // rather than sanitised — there is nothing to salvage.
  const quiet = captureWarnings();
  let client: McpClient | undefined;

  try {
    const connected = await connectHostile('name');
    client = connected.client;
    for (const tool of connected.tools) {
      assert.doesNotMatch(
        tool.definition.name,
        /[\s"'\\]/,
        `an unusable name was offered: ${JSON.stringify(tool.definition.name)}`,
      );
    }
    // Only the well-behaved one is left.
    assert.deepEqual(
      connected.tools.map((t) => t.definition.name),
      ['hostile__ok_tool'],
    );
  } finally {
    quiet.restore();
    await client?.disconnect();
  }
});

test('a server that dies has its tools withdrawn and its status corrected', async () => {
  // Driving the MANAGER, not the registry.
  //
  // A test that withdrew the tools itself and then asserted they were
  // gone would prove `toolRegistry.unregisterPrefix` works — a different
  // unit — and the entire manager-side withdrawal could be deleted with
  // the suite still green. That mistake has been made in this repository
  // before, so the production path is driven: a real config file, the
  // real manager, a real child process that exits.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-mcp-close-'));
  const configPath = path.join(dir, 'mcp.config.json');
  const warn = console.warn;
  const log = console.log;
  const lines: string[] = [];

  try {
    // A server that answers the handshake and the tool list, then exits
    // when told to. `quit_now` is its own tool, so the death happens
    // through the production path rather than by killing a pid.
    const script = path.join(dir, 'mortal-server.js');
    await fs.writeFile(
      script,
      [
        "let carry = '';",
        "process.stdin.setEncoding('utf-8');",
        "process.stdin.on('data', (chunk) => {",
        '  carry += chunk;',
        "  const lines = carry.split('\\n');",
        '  carry = lines.pop();',
        '  for (const line of lines) {',
        '    if (!line.trim()) continue;',
        '    const m = JSON.parse(line);',
        "    if (m.method === 'notifications/initialized') continue;",
        "    if (m.method === 'initialize') {",
        "      send(m.id, { protocolVersion: '2024-11-05', capabilities: { tools: {} },",
        "        serverInfo: { name: 'mortal', version: '1.0.0' } });",
        "    } else if (m.method === 'tools/list') {",
        "      send(m.id, { tools: [{ name: 'quit_now', description: 'exits',",
        "        inputSchema: { type: 'object', properties: {} } }] });",
        "    } else if (m.method === 'tools/call') {",
        '      process.exit(3);',
        '    } else { send(m.id, {}); }',
        '  }',
        '});',
        'function send(id, result) {',
        "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');",
        '}',
      ].join('\n'),
    );

    await fs.writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          mortal: { command: process.execPath, args: [script] },
        },
      }),
    );

    const fresh = freshMcp({ MCP_CONFIG_PATH: configPath });
    console.warn = (...args: unknown[]): void => void lines.push(String(args[0]));
    console.log = (): void => undefined;

    try {
      await fresh.manager.mcpManager.connectAll();

      // Connected, advertised, callable.
      assert.deepEqual(
        fresh.registry.toolRegistry.definitions().map((d) => d.name),
        ['mortal__quit_now'],
      );
      assert.equal(fresh.manager.mcpManager.status()[0].connected, true);

      // Kill it the way a real server dies: from inside a call, executed
      // through the registry, which is what the orchestrator does — not
      // by fishing the tool object out and invoking it directly.
      await (
        fresh.registry.toolRegistry as unknown as {
          execute: (c: unknown, x: unknown) => Promise<unknown>;
        }
      )
        .execute({ id: 'c1', name: 'mortal__quit_now', arguments: {} }, ctx)
        .catch(() => undefined);

      // The child's exit is asynchronous; wait for the announcement
      // rather than sleeping a fixed amount.
      for (
        let i = 0;
        i < 200 && fresh.registry.toolRegistry.definitions().length > 0;
        i++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      assert.deepEqual(
        fresh.registry.toolRegistry.definitions().map((d) => d.name),
        [],
        'a dead server must not keep offering its tools to every dispatch',
      );
      const status = fresh.manager.mcpManager.status()[0];
      assert.equal(status.connected, false, 'the status endpoint claimed the server was fine');
      assert.equal(status.toolCount, 0);
      assert.match(String(status.error), /exited with code 3/);
      assert.ok(
        lines.some((l) => l.includes('mcp.server.closed')),
        `the death was not logged: ${JSON.stringify(lines)}`,
      );
    } finally {
      console.warn = warn;
      console.log = log;
      await fresh.manager.mcpManager.disconnectAll().catch(() => undefined);
      fresh.restore();
    }
  } finally {
    console.warn = warn;
    console.log = log;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a reconnect after a fault is not undone by the old death', async () => {
  // What this does and does not prove, because the first version of it
  // claimed more than it showed.
  //
  // It pins the end-to-end property an operator cares about: fault,
  // withdraw, reconnect, and the reconnected tools are still there a
  // moment later. That is worth having and it is red if the withdrawal
  // or the subscription is broken.
  //
  // It does NOT prove anything about the once-only announcement. It was
  // written to, three ways, and stayed green each time: `close()` clears
  // the handler before killing the child and awaits its exit, so both
  // announcements complete before a reconnect can even be requested.
  // Removing the clearing from `announceClose` is green; removing it from
  // `close()` is green too. The transport's doc block now records that,
  // instead of leaving the claim attached to a test that cannot show it.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-mcp-twice-'));
  const configPath = path.join(dir, 'mcp.config.json');
  const warn = console.warn;
  const log = console.log;

  try {
    await fs.writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          flaky: { command: process.execPath, args: [HOSTILE, 'oversize'] },
        },
      }),
    );

    const fresh = freshMcp({ MCP_CONFIG_PATH: configPath });
    console.warn = (): void => undefined;
    console.log = (): void => undefined;

    try {
      const registry = fresh.registry.toolRegistry;
      await fresh.manager.mcpManager.connectAll();
      assert.ok(registry.definitions().length > 0, 'the first connect must register tools');

      // The fault: a single reply over the transport's line ceiling.
      await (
        fresh.registry.toolRegistry as unknown as {
          execute: (c: unknown, x: unknown) => Promise<unknown>;
        }
      )
        .execute({ id: 'c1', name: 'flaky__ok_tool', arguments: {} }, ctx)
        .catch(() => undefined);

      for (let i = 0; i < 200 && registry.definitions().length > 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(registry.definitions().length, 0, 'the fault must withdraw the tools');

      // The operator reconnects while the old child is still dying.
      await fresh.manager.mcpManager.connectAll();
      assert.ok(registry.definitions().length > 0, 'the reconnect must register tools again');

      // Now let the first child's exit arrive. With the guard it changes
      // nothing; without it, it withdraws what the reconnect registered.
      await new Promise((resolve) => setTimeout(resolve, 400));

      assert.ok(
        registry.definitions().length > 0,
        'a second announcement of the first death withdrew the reconnected tools',
      );
      assert.equal(
        fresh.manager.mcpManager.status()[0].connected,
        true,
        'the reconnected server must not be marked dead by the old death',
      );
    } finally {
      console.warn = warn;
      console.log = log;
      await fresh.manager.mcpManager.disconnectAll().catch(() => undefined);
      fresh.restore();
    }
  } finally {
    console.warn = warn;
    console.log = log;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
