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
const { startMockProvider, lastRequest, control } = require('./helpers/mock-provider');
const { AnthropicRuntime } = require('../src/runtime/adapters/anthropic.runtime');
const { OpenAIRuntime } = require('../src/runtime/adapters/openai.runtime');
const { GoogleRuntime } = require('../src/runtime/adapters/google.runtime');
const { OllamaRuntime } = require('../src/runtime/adapters/ollama.runtime');
const { GoogleRuntime: GoogleRuntimeClass } = require('../src/runtime/adapters/google.runtime');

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

/** The last URL the mock was called on, for path-shape assertions. */
const urls: string[] = [];
function lastUrl(): string {
  return urls[urls.length - 1] ?? '';
}

let server: Server;
before(async () => {
  server = await startMockProvider(PORT, (url: string) => urls.push(url));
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

  test(`[${name}] the output cap is sent under the field this vendor expects`, async () => {
    await build().complete(plain);
    const sent = lastRequest.get(name) as Record<string, any>;

    // Nothing asserted these field names, so renaming any of them —
    // max_tokens, max_completion_tokens, maxOutputTokens,
    // options.num_predict — passed the entire suite while silently
    // sending an unrecognised parameter the provider ignores.
    const actual =
      name === 'anthropic' ? sent.max_tokens
      : name === 'openai' ? sent.max_completion_tokens
      : name === 'google' ? sent.generationConfig?.maxOutputTokens
      : sent.options?.num_predict;
    assert.equal(actual, 100, `wrong or missing output cap field: ${JSON.stringify(sent).slice(0, 200)}`);
  });

  test(`[${name}] the tool schema is sent under the field this vendor expects`, async () => {
    await build().complete({ ...plain, tools: [TOOL] });
    const sent = lastRequest.get(name) as Record<string, any>;

    const schema =
      name === 'anthropic' ? sent.tools?.[0]?.input_schema
      : name === 'google' ? sent.tools?.[0]?.functionDeclarations?.[0]?.parameters
      : sent.tools?.[0]?.function?.parameters;
    assert.ok(schema?.properties?.path, `schema not carried: ${JSON.stringify(sent.tools)}`);
  });

  test(`[${name}] the model name is sent`, async () => {
    await build().complete(plain);
    const sent = lastRequest.get(name) as Record<string, any>;
    // Google carries it in the URL path rather than the body.
    if (name === 'google') return;
    assert.equal(sent.model, 'test-model');
  });

  test(`[${name}] finishReason and output tokens are reported from a stream`, async () => {
    const { result } = await collect(build(), plain);
    assert.ok(result.finishReason, 'a stop reason was never asserted anywhere');
    assert.equal(result.usage.outputTokens, 22, 'only inputTokens was being checked');
  });

  test(`[${name}] a stream cut before its terminal event fails instead of succeeding`, async () => {
    control.scenario = 'truncated';
    try {
      // Every adapter yielded `done` unconditionally once the line loop
      // ended, so a mid-stream reset made a half-sentence the agent's
      // durable room message — spoken aloud, fed to the next agent and
      // summarized into memory, reported as a successful turn.
      await assert.rejects(() => collect(build(), plain), /stream ended before completion/);
    } finally {
      control.scenario = 'normal';
    }
  });

  test(`[${name}] parallel tool calls are all returned, with distinct ids`, async () => {
    control.scenario = 'parallel-tools';
    try {
      const { result } = await collect(build(), { ...plain, tools: [TOOL] });
      assert.equal(result.toolCalls.length, 2, 'the mock never emitted two before');
      assert.deepEqual(
        result.toolCalls.map((c: { arguments: Record<string, unknown> }) => c.arguments.path).sort(),
        ['a.md', 'b.md'],
        'Ollama assigned rather than accumulated, losing all but the last chunk',
      );
      assert.notEqual(
        result.toolCalls[0].id,
        result.toolCalls[1].id,
        'ids are the orchestrator\'s correlation key',
      );
    } finally {
      control.scenario = 'normal';
    }
  });

  test(`[${name}] the model the provider actually ran is reported`, async () => {
    control.scenario = 'parallel-tools';
    try {
      const { result } = await collect(build(), { ...plain, tools: [TOOL] });
      // Google does not echo the model, so it keeps the requested name.
      if (name === 'google') {
        assert.equal(result.modelName, 'test-model');
      } else {
        assert.match(result.modelName, /resolved/, 'stream() returned the requested name, complete() the resolved one');
      }
    } finally {
      control.scenario = 'normal';
    }
  });

  test(`[${name}] a 4xx maps to 400 and a 5xx to 502, without leaking the body`, async () => {
    control.scenario = 'http-400';
    try {
      await assert.rejects(() => build().complete(plain), (err: unknown) => {
        assert.equal((err as { statusCode: number }).statusCode, 400);
        // The provider's body goes to `context` for the log, never into
        // the message the client sees.
        assert.doesNotMatch((err as Error).message, /bad request from upstream/);
        assert.match(
          JSON.stringify((err as { context?: unknown }).context ?? ''),
          /bad request from upstream/,
        );
        return true;
      });
    } finally {
      control.scenario = 'normal';
    }

    control.scenario = 'http-500';
    try {
      await assert.rejects(() => build().complete(plain), (err: unknown) => {
        assert.equal((err as { statusCode: number }).statusCode, 502);
        return true;
      });
    } finally {
      control.scenario = 'normal';
    }
  });

  test(`[${name}] declares its tool_choice capability honestly`, async () => {
    const runtime = build();
    // Ollama's /api/chat has no tool_choice, and claiming otherwise left
    // its forced-answer round not forced. The orchestrator branches on
    // this flag, so it has to be true of the adapter.
    assert.equal(runtime.supportsToolChoice, name !== 'ollama');
  });

  test(`[${name}] 'none' keeps tools declared and forbids them`, async () => {
    const runtime = build();
    if (!runtime.supportsToolChoice) {
      // Nothing to send: the orchestrator drops tools for this provider
      // instead, which is covered in the orchestrator suite.
      return;
    }

    await runtime.complete({ ...withToolHistory, toolChoice: 'none' });
    const sent = lastRequest.get(name) as Record<string, any>;

    if (name === 'anthropic') {
      assert.ok(sent.tools?.length, 'dropping tools while tool_use blocks remain is a 400');
      assert.deepEqual(sent.tool_choice, { type: 'none' });
    } else if (name === 'openai') {
      assert.equal(sent.tool_choice, 'none');
    } else {
      assert.ok(sent.tools?.length);
      assert.equal(sent.toolConfig?.functionCallingConfig?.mode, 'NONE');
    }
  });
}

test('[google] a qualified model name is not slash-encoded into a 404', async () => {
  await new GoogleRuntimeClass().complete({ ...plain, modelName: 'models/gemini-2.5-pro' });
  // Google's own docs use both forms; encoding the slash produced a 404.
  const url = lastUrl();
  assert.match(url, /models\/gemini-2\.5-pro:generateContent/);
  assert.doesNotMatch(url, /models%2F/);
});

test('[google] a thinking part is neither streamed nor spoken', async () => {
  control.scenario = 'thinking';
  try {
    const runtime = new GoogleRuntimeClass();

    // The mock now actually emits a part with thought:true. Without it
    // this test asserted only that *some* delta arrived, and passed with
    // the filter deleted from both stream() and complete().
    const { deltas, result } = await collect(runtime, plain);
    assert.ok(!deltas.some((d: string) => d.includes('INTERNAL REASONING')),
      `reasoning leaked into the stream: ${JSON.stringify(deltas)}`);
    assert.equal(result.content, 'Hello.');

    const completed = await runtime.complete(plain);
    assert.equal(completed.content, 'Hello.', 'and not through the non-streaming path either');
  } finally {
    control.scenario = 'normal';
  }
});
