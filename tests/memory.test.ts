import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryVectorStore } from '../src/memory/memory.store';
import { MemoryRecord } from '../src/memory/vector.types';

/** Deterministic stand-in for an embedding model: bag-of-words over a fixed vocabulary. */
const VOCAB = ['jwt', 'auth', 'token', 'mobile', 'react', 'native', 'postgres', 'coffee'];
function embed(text: string): number[] {
  const lower = text.toLowerCase();
  return VOCAB.map((word) => (lower.includes(word) ? 1 : 0));
}

function record(id: string, text: string, projectId = 'p1'): MemoryRecord {
  return {
    id, projectId, kind: 'note', text,
    embedding: embed(text), metadata: {},
    createdAt: new Date().toISOString(),
  };
}

async function seeded(): Promise<InMemoryVectorStore> {
  const store = new InMemoryVectorStore();
  await store.upsert(record('1', 'jwt auth token'));
  await store.upsert(record('2', 'mobile react native'));
  await store.upsert(record('3', 'postgres'));
  await store.upsert(record('4', 'jwt auth token', 'OTHER-PROJECT'));
  return store;
}

test('search returns the true nearest neighbour, ranked', async () => {
  const hits = await (await seeded()).search('p1', embed('auth jwt'), 3);
  assert.equal(hits[0].record.id, '1');
  assert.ok(hits[0].score >= hits[1].score, 'ranked by descending similarity');
});

test('one project can never retrieve another project\'s memory', async () => {
  const hits = await (await seeded()).search('p1', embed('jwt auth token'), 10);
  assert.ok(hits.every((hit) => hit.record.projectId === 'p1'));
});

test('an unrelated record scores zero rather than being ranked', async () => {
  const hits = await (await seeded()).search('p1', embed('auth jwt'), 3);
  assert.equal(hits.find((hit) => hit.record.id === '3')!.score, 0);
});

test('similarity is normalized, so differing vector magnitudes do not skew it', async () => {
  const store = new InMemoryVectorStore();
  await store.upsert(record('long', 'jwt auth token mobile react native postgres'));
  const hits = await store.search('p1', embed('jwt'), 1);
  // Un-normalized dot product would exceed 1 here and favour long records.
  assert.ok(hits[0].score <= 1.0001 && hits[0].score > 0, `score was ${hits[0].score}`);
});

test('keyword search is a usable fallback when embeddings are unavailable', async () => {
  const hits = await (await seeded()).keywordSearch('p1', 'postgres database', 3);
  assert.equal(hits[0].record.id, '3');
});

test('records with no embedding are still kept and findable by keyword', async () => {
  const store = new InMemoryVectorStore();
  await store.upsert({ ...record('x', 'postgres chosen'), embedding: null });
  assert.equal((await store.listByProject('p1')).length, 1);
  assert.equal((await store.keywordSearch('p1', 'postgres chosen', 5)).length, 1);
});

test('upsert replaces a record rather than duplicating it', async () => {
  const store = new InMemoryVectorStore();
  await store.upsert(record('1', 'first'));
  await store.upsert(record('1', 'second'));
  const all = await store.listByProject('p1');
  assert.equal(all.length, 1);
  assert.equal(all[0].text, 'second');
});

test('export and import round-trip the whole index', async () => {
  const store = await seeded();
  const exported = store.export();
  const restored = new InMemoryVectorStore();
  restored.import(exported);
  assert.equal(await restored.size(), await store.size());
  assert.equal((await restored.search('p1', embed('auth jwt'), 1))[0].record.id, '1');
});

test('deleting a project clears only that project\'s memory', async () => {
  const store = await seeded();
  await store.deleteByProject('p1');
  assert.equal((await store.listByProject('p1')).length, 0);
  assert.equal((await store.listByProject('OTHER-PROJECT')).length, 1);
});
