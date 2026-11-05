import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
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
