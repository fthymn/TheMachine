import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';

const PORT = 4611;
process.env.MEMORY_ENABLED = 'true';
process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${PORT}`;
process.env.MEMORY_SUMMARIZER_PROVIDER = 'ollama';

/* eslint-disable @typescript-eslint/no-require-imports */
// Required after the env is set, because config reads it at import time.
const { memoryService } = require('../src/memory/memory.service');
const { vectorStore } = require('../src/memory/memory.store');
const { resetPersistenceForTests } = require('../src/repositories');

import type { RoomMessage } from '../src/models';

/**
 * MemoryService had no test at all — only the vector store did.
 *
 * Which is how a single threshold came to be applied to two
 * incomparable score scales, and how a degenerate embedding came to
 * read as "nothing relevant exists".
 */

/** Bag-of-words embeddings over a fixed vocabulary, so scores are predictable. */
const VOCAB = ['jwt', 'auth', 'token', 'refresh', 'mobile', 'react', 'postgres'];
let embedMode: 'normal' | 'degenerate' | 'down' = 'normal';
let summary = 'The team chose JWT with refresh tokens.';

function startOllama(): Promise<Server> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (c: Buffer | string) => (raw += c));
    req.on('end', () => {
      if (embedMode === 'down') {
        res.writeHead(503);
        return res.end('down');
      }
      const body = JSON.parse(raw || '{}');

      if ((req.url ?? '').includes('/api/embed')) {
        const inputs: string[] = body.input;
        const vectors = inputs.map((text) =>
          embedMode === 'degenerate'
            ? VOCAB.map(() => 0)
            : VOCAB.map((w) => (text.toLowerCase().includes(w) ? 1 : 0)),
        );
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ embeddings: vectors }));
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'llama', done_reason: 'stop', prompt_eval_count: 1, eval_count: 1,
        message: { content: summary },
      }));
    });
  });
  return new Promise((resolve) => server.listen(PORT, () => resolve(server)));
}

function message(senderId: string, content: string): RoomMessage {
  return {
    id: `m-${Math.random()}`, projectId: 'p1', senderId,
    senderType: senderId === 'human' ? 'human' : 'agent',
    content, timestamp: new Date().toISOString(),
  };
}

let server: Server;
before(async () => {
  server = await startOllama();
});
after(() => server.close());

test('a recalled note is rendered as a prompt block', async () => {
  resetPersistenceForTests();
  embedMode = 'normal';
  await memoryService.store('p1', 'The team chose JWT with refresh tokens', 'decision');

  const block = await memoryService.recallBlock('p1', 'how does token refresh work');
  assert.match(block, /RELEVANT MEMORY/);
  assert.match(block, /refresh tokens/);
  assert.match(block, /may be out of date/, 'the agent is told not to trust it over the live conversation');
});

test('an unrelated query recalls nothing rather than the nearest note', async () => {
  resetPersistenceForTests();
  embedMode = 'normal';
  await memoryService.store('p1', 'The team chose postgres', 'decision');

  // A weak nearest neighbour injected as context is worse than none.
  assert.equal(await memoryService.recallBlock('p1', 'mobile react layout'), '');
});

test('a degenerate embedding falls back to keywords instead of reporting nothing', async () => {
  resetPersistenceForTests();
  embedMode = 'normal';
  await memoryService.store('p1', 'The team chose postgres for storage', 'decision');

  // An all-zero vector makes every cosine score 0, which reads as
  // "nothing relevant exists" rather than "the embedding was useless".
  embedMode = 'degenerate';
  const hits = await memoryService.recall('p1', 'postgres storage decision');
  assert.ok(hits.length > 0, 'the keyword path has to catch this');
});

test('the keyword fallback survives a realistic sentence', async () => {
  resetPersistenceForTests();
  embedMode = 'down';
  await memoryService.store(
    'p1',
    'Authentication uses JWT access tokens with refresh rotation.',
    'decision',
  );

  // Scored as matched-terms-over-total, so reusing the cosine threshold
  // (0.35) meant a ten-word question needed four of its terms present in
  // a one-sentence note — and the advertised fallback was inert for
  // exactly the queries an operator actually types.
  const hits = await memoryService.recall(
    'p1',
    'can you remind me how the authentication flow handles token refresh for the mobile client',
  );
  assert.ok(hits.length > 0, 'a long question must still reach a short note');
});

test('a repeated word does not lower every score', async () => {
  resetPersistenceForTests();
  embedMode = 'down';
  await memoryService.store('p1', 'JWT was chosen', 'decision');

  const once = await memoryService.recall('p1', 'jwt chosen');
  const twice = await memoryService.recall('p1', 'jwt jwt jwt chosen');
  assert.equal(once[0]?.score, twice[0]?.score, 'terms are deduplicated');
});

test('an exchange that settled nothing produces no note', async () => {
  resetPersistenceForTests();
  embedMode = 'normal';
  summary = 'NOTHING';
  try {
    const record = await memoryService.remember('p1', [
      message('human', 'coffee break?'),
      message('a1', 'sure'),
    ]);
    // Otherwise memory fills with paraphrases of small talk and every
    // retrieval surfaces them.
    assert.equal(record, null);
    assert.equal((await vectorStore.listByProject('p1')).length, 0);
  } finally {
    summary = 'The team chose JWT with refresh tokens.';
  }
});

test('a note is attributed by name, not by uuid', async () => {
  resetPersistenceForTests();
  embedMode = 'normal';
  const names = new Map([['agent-uuid-9f3a', 'Claude Opus (Software Architect)']]);

  const captured: string[] = [];
  const original = Object.getPrototypeOf(memoryService).summarize;
  Object.getPrototypeOf(memoryService).summarize = async function (transcript: string) {
    captured.push(transcript);
    return original.call(this, transcript);
  };

  try {
    await memoryService.remember(
      'p1',
      [message('agent-uuid-9f3a', 'We should use JWT')],
      names,
    );
    // Without the map every durable note attributed its decisions to
    // `agent:9f3a-…`, which is useless to a later session.
    assert.match(captured[0], /Claude Opus \(Software Architect\)/);
    assert.doesNotMatch(captured[0], /agent:agent-uuid/);
  } finally {
    Object.getPrototypeOf(memoryService).summarize = original;
  }
});

test('a dead provider costs recall, not the room', async () => {
  resetPersistenceForTests();
  embedMode = 'down';

  // Memory is an enrichment: every path returns rather than throwing.
  const record = await memoryService.store('p1', 'written while ollama was down', 'note');
  assert.equal(record.embedding, null, 'kept, and keyword-reachable');
  assert.deepEqual(await memoryService.recall('p1', 'nothing matches this at all'), []);
  assert.equal(await memoryService.recallBlock('p1', 'unrelated'), '');
});

test('changing the embedding model is reported rather than silently voiding memory', async () => {
  resetPersistenceForTests();
  embedMode = 'normal';
  await vectorStore.upsert({
    id: 'old', projectId: 'p1', kind: 'note', text: 'embedded at another dimension',
    embedding: [1, 2, 3], embeddingModel: 'other-model',
    metadata: {}, createdAt: new Date().toISOString(),
  });

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (msg: unknown) => warnings.push(String(msg));
  try {
    await memoryService.recall('p1', 'jwt auth');
  } finally {
    console.warn = originalWarn;
  }

  // Dimension mismatch excluded every older record from vector search
  // with no signal, so a model swap looked like memory loss.
  assert.ok(
    warnings.some((w) => /different dimension/.test(w)),
    `expected a warning, got: ${JSON.stringify(warnings)}`,
  );
});
