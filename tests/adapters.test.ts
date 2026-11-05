import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';

const PORT = 4311;
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${PORT}`;
process.env.OPENAI_BASE_URL = `http://127.0.0.1:${PORT}`;
process.env.GOOGLE_BASE_URL = `http://127.0.0.1:${PORT}`;
process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${PORT}`;
process.env.ANTHROPIC_API_KEY = 'test';
process.env.OPENAI_API_KEY = 'test';
process.env.GOOGLE_API_KEY = 'test';

/* eslint-disable @typescript-eslint/no-require-imports */
// Required after the env is set, because config reads it at import time.
const { startMockProvider, lastRequest } = require('./helpers/mock-provider');
const { AnthropicRuntime } = require('../src/runtime/adapters/anthropic.runtime');
const { OpenAIRuntime } = require('../src/runtime/adapters/openai.runtime');
const { GoogleRuntime } = require('../src/runtime/adapters/google.runtime');
const { OllamaRuntime } = require('../src/runtime/adapters/ollama.runtime');

import type {
  CompletionRequest, IAgentRuntime, StreamEvent, ToolDefinition,
} from '../src/runtime/runtime.types';

const TOOL: ToolDefinition = {
  name: 'vault_read',
  description: 'Read a note',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};

const plain: CompletionRequest = {
  systemPrompt: 'You are an architect.',
  modelName: 'test-model',
  maxTokens: 100,
  messages: [{ role: 'user', content: 'Operator: hello' }],
};

/** A transcript that already contains a completed tool round-trip. */
const withToolHistory: CompletionRequest = {
  ...plain,
  tools: [TOOL],
  messages: [
    { role: 'user', content: 'Operator: read the note' },
    {
      role: 'assistant',
      content: 'Reading.',
      toolCalls: [{ id: 'c1', name: 'vault_read', arguments: { path: 'a.md' } }],
    },
    {
      role: 'tool',
      content: '# Heading',
      toolResult: { callId: 'c1', name: 'vault_read', content: '# Heading', isError: false },
    },
    { role: 'user', content: 'Operator: and?' },
  ],
};

async function collect(runtime: IAgentRuntime, request: CompletionRequest) {
  const deltas: string[] = [];
  let result: StreamEvent extends { type: 'done'; result: infer R } ? R : never = null as never;
  for await (const event of runtime.stream(request)) {
    if (event.type === 'delta') deltas.push(event.text);
    else result = event.result as never;
  }
  return { deltas, result };
}

const RUNTIMES: Array<[string, () => IAgentRuntime]> = [
  ['anthropic', () => new AnthropicRuntime()],
  ['openai', () => new OpenAIRuntime()],
  ['google', () => new GoogleRuntime()],
  ['ollama', () => new OllamaRuntime()],
];

let server: Server;
before(async () => {
  server = await startMockProvider(PORT);
});
after(() => server.close());

for (const [name, build] of RUNTIMES) {
  test(`[${name}] complete() normalizes text and usage`, async () => {
    const result = await build().complete(plain);
    assert.equal(result.content, 'Hello.');
    assert.equal(result.usage.inputTokens, 11);
    assert.equal(result.usage.outputTokens, 22);
    assert.deepEqual(result.toolCalls, []);
  });

  test(`[${name}] complete() parses a tool call into a normalized shape`, async () => {
    const result = await build().complete({ ...plain, tools: [TOOL] });
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].name, 'vault_read');
    assert.equal(result.toolCalls[0].arguments.path, 'a.md', 'JSON-string args are decoded');
    assert.ok(result.toolCalls[0].id, 'an id is synthesized when the vendor omits one');
  });

  test(`[${name}] stream() emits deltas and assembles the same final text`, async () => {
    const { deltas, result } = await collect(build(), plain);
    assert.equal(deltas.length, 3, 'text arrives in pieces');
    assert.equal(result.content, 'Hello.');
    assert.equal(result.usage.inputTokens, 11);
  });

  test(`[${name}] stream() reassembles fragmented tool calls`, async () => {
    const { result } = await collect(build(), { ...plain, tools: [TOOL] });
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].name, 'vault_read', 'name fragments concatenated');
    assert.equal(result.toolCalls[0].arguments.path, 'notes/x.md', 'argument fragments concatenated');
  });

  test(`[${name}] the request puts the system prompt where the vendor expects it`, async () => {
    await build().complete(withToolHistory);
    const sent = lastRequest.get(name) as Record<string, any>;

    if (name === 'anthropic') {
      assert.equal(sent.system, 'You are an architect.', 'top-level field');
    } else if (name === 'google') {
      assert.equal(sent.systemInstruction.parts[0].text, 'You are an architect.');
    } else {
      assert.equal(sent.messages[0].role, 'system', 'just another message');
    }
  });

  test(`[${name}] tool results are translated into the vendor's own shape`, async () => {
    await build().complete(withToolHistory);
    const sent = lastRequest.get(name) as Record<string, any>;
    const wire = JSON.stringify(sent.messages ?? sent.contents);

    if (name === 'anthropic') assert.match(wire, /tool_result/);
    else if (name === 'google') assert.match(wire, /functionResponse/);
    else assert.match(wire, /"role":"tool"/);
  });

  test(`[${name}] the assistant role uses the vendor's own name for it`, async () => {
    await build().complete(withToolHistory);
    const sent = lastRequest.get(name) as Record<string, any>;
    const wire = JSON.stringify(sent.messages ?? sent.contents);
    assert.match(wire, name === 'google' ? /"role":"model"/ : /"role":"assistant"/);
  });

  test(`[${name}] tool definitions reach the provider`, async () => {
    await build().complete(withToolHistory);
    assert.match(JSON.stringify(lastRequest.get(name)), /vault_read/);
  });
}
