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
