import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { env } from '../src/config/env';
import { McpClient } from '../src/mcp/mcp.client';
import { ToolRegistry } from '../src/tools/tool.registry';
import { ITool } from '../src/tools/tool.types';

const ctx = { projectId: 'p1', agentId: 'a1', agentName: 'Claude Opus' };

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
