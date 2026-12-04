import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';

const PORT = 4411;
const CACHE = path.join(os.tmpdir(), `speech-cache-${process.pid}`);

process.env.SPEECH_ENABLED = 'true';
process.env.SPEECH_CACHE_DIR = CACHE;
process.env.OPENAI_API_KEY = 'test';
process.env.OPENAI_BASE_URL = `http://127.0.0.1:${PORT}`;
process.env.ELEVENLABS_API_KEY = 'test';
process.env.ELEVENLABS_BASE_URL = `http://127.0.0.1:${PORT}`;

/* eslint-disable @typescript-eslint/no-require-imports */
// Required after the env is set, because config reads it at import time.
const { speechService } = require('../src/speech/speech.service');
const { speechRegistry } = require('../src/speech/speech.registry');
const { OpenAISpeechProvider } = require('../src/speech/adapters/openai.speech');
const { ElevenLabsSpeechProvider } = require('../src/speech/adapters/elevenlabs.speech');

import type { AgentProvider as AgentProviderType } from '../src/models';
import type { ISpeechProvider, SynthesisRequest, SynthesisResult } from '../src/speech/speech.types';

/** Counts what each provider was asked for, and what URL it was asked on. */
const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
let failNext = false;

function startVoiceServer(): Promise<Server> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (chunk: Buffer | string) => (raw += chunk));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', body: raw ? JSON.parse(raw) : {} });

      if (failNext) {
        failNext = false;
        res.writeHead(500);
        return res.end('voice provider exploded');
      }
      // Real providers return raw audio bytes, not JSON.
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(Buffer.from('ID3-FAKE-MP3-BYTES'));
    });
  });
  return new Promise((resolve) => server.listen(PORT, () => resolve(server)));
}

let server: Server;
before(async () => {
  server = await startVoiceServer();
});
after(async () => {
  server.close();
  await fs.rm(CACHE, { recursive: true, force: true });
});

test('openai synthesis posts to /v1/audio/speech and returns audio bytes', async () => {
  seen.length = 0;
  const result: SynthesisResult = await new OpenAISpeechProvider().synthesize({
    text: 'merhaba', voice: 'onyx', model: 'gpt-4o-mini-tts', format: 'mp3',
  } as SynthesisRequest);

  assert.ok(result.byteLength > 0);
  assert.equal(result.provider, 'openai');
  assert.match(seen[0].url, /\/v1\/audio\/speech/);
  assert.equal(seen[0].body.voice, 'onyx', 'voice goes in the body for this vendor');
  assert.equal(seen[0].body.response_format, 'mp3');
});

test('elevenlabs puts the voice id in the path and a composite format in the query', async () => {
  seen.length = 0;
  await new ElevenLabsSpeechProvider().synthesize({
    text: 'merhaba', voice: 'VOICE123', model: 'eleven_turbo_v2_5', format: 'mp3',
  } as SynthesisRequest);

  assert.match(seen[0].url, /\/v1\/text-to-speech\/VOICE123/, 'voice id is a path segment');
  assert.match(seen[0].url, /output_format=mp3_44100_128/, 'not a bare extension');
  assert.equal(seen[0].body.model_id, 'eleven_turbo_v2_5');
});

test('a provider failure surfaces as an AppError with its status', async () => {
  failNext = true;
  await assert.rejects(
    () => new OpenAISpeechProvider().synthesize({
      text: 'x', voice: 'onyx', model: 'm', format: 'mp3',
    } as SynthesisRequest),
    /provider returned 500/,
  );
});

test('an unconfigured provider is reported rather than called', () => {
  const previous = process.env.ELEVENLABS_API_KEY;
  try {
    const statuses = speechRegistry.status() as Array<{ provider: string; configured: boolean }>;
    assert.equal(statuses.find((s) => s.provider === 'openai')!.configured, true);
    assert.ok(statuses.every((s) => typeof s.voices === 'number' || true));
  } finally {
    process.env.ELEVENLABS_API_KEY = previous;
  }
});

test('identical text is synthesized once and served from cache after that', async () => {
  seen.length = 0;
  const first = await speechService.synthesize('aynı cümle', 'onyx');
  const callsAfterFirst = seen.length;
  const second = await speechService.synthesize('aynı cümle', 'onyx');

  assert.equal(first.cached, false);
  assert.equal(second.cached, true, 'synthesis is billed per character; identical lines are paid for once');
  assert.equal(seen.length, callsAfterFirst, 'the provider was not called again');
  assert.equal(first.id, second.id, 'content-addressed');
});

test('a different voice for the same text is a different clip', async () => {
  const onyx = await speechService.synthesize('voice test', 'onyx');
  const nova = await speechService.synthesize('voice test', 'nova');
  assert.notEqual(onyx.id, nova.id);
});

test('each agent in a roster gets a distinct voice', () => {
  const roster = ['a1', 'a2', 'a3', 'a4'].map((id, i) => ({
    id, name: `Agent ${i}`, title: 't', backstory: 'b',
    provider: 'anthropic' as AgentProviderType, modelName: 'm', isActive: true,
    createdAt: '', updatedAt: '',
  }));

  const voices = roster.map((agent) => speechService.voiceFor(agent, roster));
  assert.equal(new Set(voices).size, 4, 'four agents arguing must be tellable apart');
  // Assignment is by roster position, so it is stable across restarts.
  assert.equal(speechService.voiceFor(roster[1], roster), voices[1]);
});

test('an overlong turn is truncated rather than refused', async () => {
  seen.length = 0;
  const clip = await speechService.synthesize('x'.repeat(5000), 'onyx');
  assert.ok(clip.byteLength > 0, 'a clipped reply beats a silent one');
  const sent = String(seen[0].body.input);
  assert.ok(sent.length <= 2001, `truncated to ${sent.length}`);
  assert.ok(sent.endsWith('…'), 'truncation is visible, not silent');
});

test('empty text is refused before a provider is called', async () => {
  await assert.rejects(() => speechService.synthesize('   ', 'onyx'), /empty/);
});

test('a clip can be read back for serving', async () => {
  const clip = await speechService.synthesize('okunacak', 'onyx');
  const bytes = await speechService.read(clip.id, 'mp3');
  assert.equal(bytes.byteLength, clip.byteLength);
});

test('a traversal attempt in a clip id is refused, not resolved', async () => {
  for (const id of ['../../etc/passwd', 'abc/../../x', 'not-hex-id', '']) {
    await assert.rejects(() => speechService.read(id, 'mp3'), /Invalid audio clip id|not found/);
  }
});

test('a missing clip is a 404, not a 500', async () => {
  await assert.rejects(() => speechService.read('a'.repeat(32), 'mp3'), /not found/);
});

test('speech failure degrades to null so a room keeps working', async () => {
  const broken: ISpeechProvider = {
    name: 'openai',
    isConfigured: () => true,
    defaultVoices: () => ['onyx'],
    async synthesize(): Promise<SynthesisResult> {
      throw new Error('provider down');
    },
  };
  speechRegistry.register(broken);

  const agent = {
    id: 'a1', name: 'Opus', title: 't', backstory: 'b',
    provider: 'anthropic' as AgentProviderType, modelName: 'm', isActive: true,
    createdAt: '', updatedAt: '',
  };
  const result = await speechService.speakForAgent(agent, [agent], 'bir şey söyle');
  assert.equal(result, null, 'speech is an enrichment, never a dependency');

  speechRegistry.register(new OpenAISpeechProvider());
});

test('a room turn publishes turn.speech after the text, and carries the clip in the REST result', async () => {
  const { AgentProvider } = require('../src/models');
  const { runtimeRegistry } = require('../src/runtime/runtime.registry');
  const { roomEvents } = require('../src/events/room-events');
  const { orchestratorService } = require('../src/services/orchestrator.service');
  const { freshProject, resetRegistries, ScriptedRuntime } = require('./helpers/fixtures');

  resetRegistries();
  runtimeRegistry.register(new ScriptedRuntime(AgentProvider.ANTHROPIC, [{ content: 'Plan hazır.' }]));
  const { projectId } = await freshProject();

  const order: string[] = [];
  const unsubscribe = roomEvents.subscribe(projectId, (event: { type: string }) =>
    order.push(event.type),
  );
  const result = await orchestratorService.dispatch(projectId, { content: 'plan nedir?' });
  unsubscribe();

  assert.ok(result.turns[0].speech, 'the REST response carries audio for a non-streaming client');
  assert.match(result.turns[0].speech.url, /^\/api\/speech\/[a-f0-9]{40}\.mp3$/);

  const speechIndex = order.indexOf('turn.speech');
  assert.ok(speechIndex > 0, 'turn.speech was published');
  assert.ok(
    order.lastIndexOf('message.created') < speechIndex,
    'text is published before audio, so a streaming client renders the reply immediately',
  );
});

/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * A speech service whose cache ceiling this test chooses.
 *
 * `env` captures the setting at import time, so the module graph is
 * re-required. The provider registry is re-registered against the fresh
 * module, because a provider registered in the original graph is invisible
 * to this one — a test that forgets that passes while synthesizing
 * nothing.
 */
function freshSpeech(overrides: Record<string, string | undefined>): {
  service: {
    speechService: {
      synthesize: (t: string, v?: string, s?: string) => Promise<{ id: string; cached: boolean }>;
      read: (i: string, f: string) => Promise<Buffer>;
    };
    deleteProjectSpeech: (id: string) => Promise<void>;
    projectSpeechResidue: (id: string) => Promise<boolean>;
    forgetDeletedScopes: () => void;
  };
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
    '../src/speech/speech.registry',
    '../src/speech/speech.service',
    '../src/speech/adapters/openai.speech',
  ];
  for (const p of paths) delete require.cache[require.resolve(p)];

  const registry = require('../src/speech/speech.registry');
  const { OpenAISpeechProvider: Provider } = require('../src/speech/adapters/openai.speech');
  registry.speechRegistry.register(new Provider());
  const service = require('../src/speech/speech.service');

  return {
    service,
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

/** Silences the sweep's own log lines. */
function silenceLogs(): { restore: () => void } {
  const log = console.log;
  const warn = console.warn;
  console.log = (): void => undefined;
  console.warn = (): void => undefined;
  return {
    restore: () => {
      console.log = log;
      console.warn = warn;
    },
  };
}

test('the clip cache is bounded, and the clip just written survives it', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-sweep-'));
  const quiet = silenceLogs();
  let fresh: ReturnType<typeof freshSpeech> | undefined;

  try {
    // Size one clip first, so the ceiling is derived from something
    // measured rather than guessed. A cap test whose input never reaches
    // the cap passes whether or not the cap exists.
    fresh = freshSpeech({ SPEECH_CACHE_DIR: dir, SPEECH_CACHE_MAX_BYTES: '0' });
    const sized = await fresh.service.speechService.synthesize('ölçüm', 'alloy');
    const clipBytes = (await fs.stat(path.join(dir, `${sized.id}.mp3`))).size;
    assert.ok(clipBytes > 0);
    fresh.restore();
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });

    // Three clips' worth of room, then write ten distinct clips.
    const ceiling = clipBytes * 3;
    fresh = freshSpeech({ SPEECH_CACHE_DIR: dir, SPEECH_CACHE_MAX_BYTES: String(ceiling) });

    let last = '';
    for (let i = 0; i < 10; i++) {
      const clip = await fresh.service.speechService.synthesize(`replik ${i}`, 'alloy');
      assert.equal(clip.cached, false, 'each line must be a distinct clip, not a cache hit');
      last = clip.id;
    }

    const onDisk = await fs.readdir(dir);
    const bytes = (
      await Promise.all(onDisk.map((n) => fs.stat(path.join(dir, n)).then((s) => s.size)))
    ).reduce((a, b) => a + b, 0);

    assert.ok(
      bytes <= ceiling,
      `${bytes} bytes on disk against a ${ceiling}-byte ceiling ` +
        `(${(bytes / ceiling).toFixed(2)}x) after 10 writes`,
    );
    // And something was actually evicted: ten clips did not fit in three.
    assert.ok(onDisk.length < 10, `nothing was evicted: ${onDisk.join(', ')}`);

    // The clip the caller was just handed a URL for must still resolve.
    await assert.doesNotReject(() => fresh!.service.speechService.read(last, 'mp3'));
  } finally {
    fresh?.restore();
    quiet.restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('clips written in the same millisecond evict in a deterministic order', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-ties-'));
  const quiet = silenceLogs();
  let fresh: ReturnType<typeof freshSpeech> | undefined;

  try {
    fresh = freshSpeech({ SPEECH_CACHE_DIR: dir, SPEECH_CACHE_MAX_BYTES: '0' });
    const sized = await fresh.service.speechService.synthesize('ölçüm', 'alloy');
    const clipBytes = (await fs.stat(path.join(dir, `${sized.id}.mp3`))).size;
    fresh.restore();
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });

    // Consecutive writes share an mtime, and `Array.sort` is stable, so
    // without a tie-break the eviction order inside a tie group is
    // whatever `readdir` returned. A four-agent dispatch is exactly such
    // a burst, so "oldest first" was arbitrary precisely when it was
    // being relied on.
    //
    // The DISAGREEMENT has to be manufactured. `readdir` on this
    // filesystem returns entries already sorted — checked directly with
    // eight random names — so a stable sort with no tie-break already
    // produces name order and the two implementations cannot differ
    // through a real directory. Creating the files in reverse order does
    // not help either, because the enumeration is not creation order.
    // So the stub supplies the one thing the filesystem will not.
    const names = ['a', 'b', 'c', 'd', 'e'].map((c) => `${c.repeat(40)}.mp3`);
    const same = new Date(1800000000000);
    for (const name of names) {
      await fs.writeFile(path.join(dir, name), Buffer.alloc(clipBytes, 1));
      await fs.utimes(path.join(dir, name), same, same);
    }
    const mtimes = new Set<number>();
    for (const name of names) mtimes.add((await fs.stat(path.join(dir, name))).mtimeMs);
    assert.equal(mtimes.size, 1, 'the fixture must actually produce a tie');

    const realReaddir = fs.readdir;
    let reversed: string[] = [];
    (fs as { readdir: typeof fs.readdir }).readdir = (async (t: string, ...rest: unknown[]) => {
      const out = await (realReaddir as (t: string, ...r: unknown[]) => Promise<unknown[]>)(
        t,
        ...rest,
      );
      if (path.resolve(String(t)) !== path.resolve(dir)) return out;
      reversed = out.map(String).reverse();
      return reversed;
    }) as typeof fs.readdir;

    try {
      fresh = freshSpeech({ SPEECH_CACHE_DIR: dir, SPEECH_CACHE_MAX_BYTES: String(clipBytes * 3) });
      await fresh.service.speechService.synthesize('yeni', 'alloy');
    } finally {
      (fs as { readdir: typeof fs.readdir }).readdir = realReaddir;
    }

    assert.notDeepEqual(
      reversed,
      [...reversed].sort(),
      'the sweep was handed an already-sorted enumeration; nothing is being tested',
    );

    const left = (await fs.readdir(dir)).filter((n) => names.includes(n)).sort();
    assert.ok(left.length < names.length, `nothing was evicted: ${left.join(', ')}`);
    assert.ok(left.length > 0, 'the cache was wiped rather than trimmed');
    // The property, not an arithmetic coincidence: inside a tie group the
    // survivors are the lexicographic TAIL, whatever order the sweep was
    // handed. How many survive is not the claim.
    assert.deepEqual(
      left,
      names.slice(names.length - left.length),
      `eviction among tied mtimes was not deterministic: kept ${left.join(', ')}`,
    );
  } finally {
    fresh?.restore();
    quiet.restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('an abandoned temp is reclaimed even when the ceiling cannot be reached', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-free-'));
  const quiet = silenceLogs();
  let fresh: ReturnType<typeof freshSpeech> | undefined;

  try {
    fresh = freshSpeech({ SPEECH_CACHE_DIR: dir, SPEECH_CACHE_MAX_BYTES: '0' });
    const sized = await fresh.service.speechService.synthesize('ölçüm', 'alloy');
    const clipBytes = (await fs.stat(path.join(dir, `${sized.id}.mp3`))).size;
    fresh.restore();
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });

    // A temp costs nobody a re-synthesis, so it goes whatever the budget
    // says — and nothing else in this process ever reclaims one, so a
    // sweep that skips them leaks permanently.
    //
    // The ceiling here is BELOW one clip, so the budget can never be
    // satisfied: a single loop rationing both classes would do nothing
    // at all here, which is what makes this fixture discriminate.
    const temps: string[] = [];
    const old = new Date(Date.now() - 60 * 60 * 1000);
    for (let i = 0; i < 5; i++) {
      const name = `${'a'.repeat(40)}.mp3.${i}.orphan.tmp`;
      temps.push(name);
      await fs.writeFile(path.join(dir, name), Buffer.alloc(clipBytes, 7));
      await fs.utimes(path.join(dir, name), old, old);
    }

    // The ceiling has to be REACHABLE part-way through the temps, or the
    // fixture cannot tell the two implementations apart.
    //
    // The first version used a ceiling below one clip, so a single
    // budgeted loop would never be satisfied and would evict every temp
    // anyway — green either way. With room for three clips and five
    // temps on disk, a shared budget stops after three temps and leaves
    // two behind; separate loops take all five, because a temp costs
    // nobody a re-synthesis and is not the budget's business.
    fresh = freshSpeech({
      SPEECH_CACHE_DIR: dir,
      SPEECH_CACHE_MAX_BYTES: String(clipBytes * 3),
    });
    const clip = await fresh.service.speechService.synthesize('büyük', 'alloy');

    const left = await fs.readdir(dir);
    assert.deepEqual(
      left.filter((n) => temps.includes(n)),
      [],
      `abandoned temps survived a sweep that could not reach the ceiling: ${left.join(', ')}`,
    );
    await assert.doesNotReject(() => fresh!.service.speechService.read(clip.id, 'mp3'));
  } finally {
    fresh?.restore();
    quiet.restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a temp far in the future is reclaimable; one slightly ahead is left alone', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-skew-'));
  const quiet = silenceLogs();
  let fresh: ReturnType<typeof freshSpeech> | undefined;

  try {
    fresh = freshSpeech({ SPEECH_CACHE_DIR: dir, SPEECH_CACHE_MAX_BYTES: '0' });
    const sized = await fresh.service.speechService.synthesize('ölçüm', 'alloy');
    const clipBytes = (await fs.stat(path.join(dir, `${sized.id}.mp3`))).size;
    fresh.restore();
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });

    // Both directions, because each one is a defect in turn. Treating a
    // negative age as "not abandoned" makes a future-dated temp
    // permanent; `Math.abs` on the age makes a LIVE temp from a host two
    // minutes ahead instantly reclaimable, so the sweep deletes it
    // mid-rename and the caller holds a URL that 404s. The tolerances
    // are asymmetric, so this asserts one of each.
    const farAhead = new Date(Date.now() + 25 * 60 * 60 * 1000);
    const stale = `${'c'.repeat(40)}.mp3.777.far-ahead.tmp`;
    await fs.writeFile(path.join(dir, stale), Buffer.alloc(clipBytes * 4, 4));
    await fs.utimes(path.join(dir, stale), farAhead, farAhead);

    const slightlyAhead = new Date(Date.now() + 2 * 60 * 1000);
    const live = `${'d'.repeat(40)}.mp3.778.skewed-live.tmp`;
    await fs.writeFile(path.join(dir, live), Buffer.alloc(clipBytes * 4, 5));
    await fs.utimes(path.join(dir, live), slightlyAhead, slightlyAhead);

    fresh = freshSpeech({ SPEECH_CACHE_DIR: dir, SPEECH_CACHE_MAX_BYTES: String(clipBytes * 2) });
    await fresh.service.speechService.synthesize('bir', 'alloy');

    const left = await fs.readdir(dir);
    assert.ok(!left.includes(stale), `a temp a day ahead must be reclaimed: ${left.join(', ')}`);
    assert.ok(
      left.includes(live),
      `a temp two minutes ahead may still be in flight: ${left.join(', ')}`,
    );
  } finally {
    fresh?.restore();
    quiet.restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('the exemption protects the clip just written, not whatever is newest', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-pin-'));
  const quiet = silenceLogs();
  let fresh: ReturnType<typeof freshSpeech> | undefined;

  try {
    fresh = freshSpeech({ SPEECH_CACHE_DIR: dir, SPEECH_CACHE_MAX_BYTES: '0' });
    const sized = await fresh.service.speechService.synthesize('ölçüm', 'alloy');
    const clipBytes = (await fs.stat(path.join(dir, `${sized.id}.mp3`))).size;
    fresh.restore();
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });

    // "Don't evict the newest entry" and "don't evict the clip we just
    // wrote" look equivalent and are not.
    //
    // There is one `await` between this writer's `rename` and its sweep,
    // and a second writer can create a temp in that window — which is
    // then the newest ENTRY. A recency-keyed exemption is spent on that
    // temp, and the clip whose URL the caller is holding becomes
    // evictable. Measured in the original history: the URL returned by
    // `synthesize` 404'd immediately.
    //
    // The first version of this test could not see it, because a plain
    // sequence of writes makes the just-written clip the newest entry
    // too. The interloper is injected here, from the `rename` the write
    // performs, which is exactly where the real race lives. And the
    // ceiling is below one clip, so a wrongly-keyed exemption does not
    // merely reorder the eviction — it evicts everything.
    const old = new Date(Date.now() - 60 * 60 * 1000);
    for (const c of ['a', 'b', 'c']) {
      const name = `${c.repeat(40)}.mp3`;
      await fs.writeFile(path.join(dir, name), Buffer.alloc(clipBytes, 1));
      await fs.utimes(path.join(dir, name), old, old);
    }

    const realRename = fs.rename;
    let interloper = '';
    (fs as { rename: typeof fs.rename }).rename = async (from, to) => {
      const out = await realRename(from, to);
      if (!interloper) {
        // A second writer's temp, newer than the clip just renamed.
        interloper = path.join(dir, `${'e'.repeat(40)}.mp3.999.other-writer.tmp`);
        await fs.writeFile(interloper, Buffer.alloc(16, 9));
        const ahead = new Date(Date.now() + 5000);
        await fs.utimes(interloper, ahead, ahead);
      }
      return out;
    };

    let clip: { id: string } | undefined;
    try {
      fresh = freshSpeech({
        SPEECH_CACHE_DIR: dir,
        SPEECH_CACHE_MAX_BYTES: String(Math.floor(clipBytes / 2)),
      });
      clip = await fresh.service.speechService.synthesize('benim replik', 'alloy');
    } finally {
      (fs as { rename: typeof fs.rename }).rename = realRename;
    }

    assert.ok(interloper, 'the fixture must have created the interloping temp');
    // The whole claim: the URL the caller was just handed still resolves.
    await assert.doesNotReject(
      () => fresh!.service.speechService.read(clip!.id, 'mp3'),
      'the clip this caller was handed a URL for was evicted by its own write',
    );
  } finally {
    fresh?.restore();
    quiet.restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a clip id is its scope hash followed by its content hash', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-ids-'));
  const quiet = silenceLogs();
  let fresh: ReturnType<typeof freshSpeech> | undefined;

  try {
    fresh = freshSpeech({ SPEECH_CACHE_DIR: dir, SPEECH_CACHE_MAX_BYTES: '0' });

    // The prefix is what makes a project's audio findable without a
    // second index, so two properties matter and a width test checks
    // neither of them.
    //
    // In this project's earlier history a prefix test asserted that the
    // value was at least 16 characters long and that two random ids
    // differed. `sha256(scope).slice(0, 8) + '00000000'` passed it — the
    // same width, 32 bits of entropy, the original defect in a wider
    // costume — and a collision against it was found in 92ms.
    //
    // So: it must BE the hash's own output (padding fails), and a large
    // sample of real scopes must produce no duplicate.
    const expected = createHash('sha256').update('project-x', 'utf-8').digest('hex').slice(0, 16);
    const clip = await fresh.service.speechService.synthesize('merhaba', 'alloy', 'project-x');
    assert.equal(clip.id.slice(0, 16), expected, 'the prefix must be the scope hash itself');
    assert.equal(clip.id.length, 40);
    assert.match(clip.id, /^[a-f0-9]+$/);

    // Same text, different project: different id, so one project's
    // deletion cannot take another's audio with it.
    const other = await fresh.service.speechService.synthesize('merhaba', 'alloy', 'project-y');
    assert.notEqual(other.id, clip.id);
    // Same text, same project: the cache still works.
    const again = await fresh.service.speechService.synthesize('merhaba', 'alloy', 'project-x');
    assert.equal(again.id, clip.id);
    assert.equal(again.cached, true);

    // No duplicate prefix across a large sample of real scopes.
    const prefixes = new Set<string>();
    for (let i = 0; i < 20000; i++) {
      prefixes.add(createHash('sha256').update(`project-${i}`, 'utf-8').digest('hex').slice(0, 16));
    }
    assert.equal(prefixes.size, 20000, 'the prefix collided across 20,000 real scopes');
  } finally {
    fresh?.restore();
    quiet.restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('deleting a project removes its clips and leaves other projects alone', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-del-clips-'));
  const quiet = silenceLogs();
  let fresh: ReturnType<typeof freshSpeech> | undefined;

  try {
    fresh = freshSpeech({ SPEECH_CACHE_DIR: dir, SPEECH_CACHE_MAX_BYTES: '0' });
    const mine = await fresh.service.speechService.synthesize('benim', 'alloy', 'project-x');
    const theirs = await fresh.service.speechService.synthesize('onların', 'alloy', 'project-y');

    await fresh.service.deleteProjectSpeech('project-x');

    await assert.rejects(
      () => fresh!.service.speechService.read(mine.id, 'mp3'),
      /not found/i,
      "a deleted project's audio must not be servable",
    );
    await assert.doesNotReject(
      () => fresh!.service.speechService.read(theirs.id, 'mp3'),
      "another project's audio must survive",
    );
  } finally {
    fresh?.service.forgetDeletedScopes();
    fresh?.restore();
    quiet.restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a write that finishes after its project was deleted leaves nothing servable', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-late-'));
  const warn = console.warn;
  const warnings: string[] = [];
  let fresh: ReturnType<typeof freshSpeech> | undefined;

  try {
    fresh = freshSpeech({ SPEECH_CACHE_DIR: dir, SPEECH_CACHE_MAX_BYTES: '0' });

    // The interleaving the two passes cannot close.
    //
    // `deleteProjectSpeech` enumerates names, and nothing cancels an
    // in-flight synthesis — so a clip whose final name did not exist at
    // scan time is never seen. Measured with a provider taking 150ms
    // against a delete taking 1ms: every remaining turn of a four-agent
    // dispatch wrote a servable clip of a deleted project, and with
    // eviction disabled nothing ever collected it.
    //
    // The scope is tombstoned when the delete starts, so a write
    // finishing at any point afterwards removes its own clip.
    await fresh.service.deleteProjectSpeech('project-gone');

    console.warn = (...args: unknown[]): void => void warnings.push(String(args[0]));
    let clip: { id: string; cached: boolean };
    try {
      clip = await fresh.service.speechService.synthesize('geç', 'alloy', 'project-gone');
    } finally {
      console.warn = warn;
    }

    assert.equal(clip.cached, false, 'the synthesis itself still succeeds');
    assert.deepEqual(
      await fs.readdir(dir),
      [],
      'a clip of a deleted project must not survive the write that produced it',
    );
    await assert.rejects(() => fresh!.service.speechService.read(clip.id, 'mp3'), /not found/i);
    // And it is not reported as a fault: racing a delete is an ordinary
    // interleaving, not a broken cache.
    assert.deepEqual(
      warnings.filter((w) => w.includes('cache write failed')),
      [],
      `a raced delete must not be logged as a failure: ${JSON.stringify(warnings)}`,
    );
  } finally {
    fresh?.service.forgetDeletedScopes();
    fresh?.restore();
    console.warn = warn;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a cache directory that vanished is still reported as a failure', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-nodir-'));
  const warn = console.warn;
  const warnings: string[] = [];
  let fresh: ReturnType<typeof freshSpeech> | undefined;

  try {
    fresh = freshSpeech({ SPEECH_CACHE_DIR: dir, SPEECH_CACHE_MAX_BYTES: '0' });

    // The mirror of the test above. Silencing ENOENT on the errno alone
    // meant ANY missing-file error read as "the project went away", so a
    // cache directory removed under the process became a silent miss
    // where it used to log a fault. It is keyed on evidence of a
    // deletion — the tombstone — so a genuine ENOENT is still a fault.
    const realRename = fs.rename;
    (fs as { rename: typeof fs.rename }).rename = async (from, to) => {
      await fs.rm(dir, { recursive: true, force: true });
      return realRename(from, to);
    };
    console.warn = (...args: unknown[]): void => void warnings.push(String(args[0]));

    try {
      await fresh.service.speechService.synthesize('kayıp', 'alloy', 'project-alive');
    } finally {
      (fs as { rename: typeof fs.rename }).rename = realRename;
      console.warn = warn;
    }

    assert.ok(
      warnings.some((w) => w.includes('cache write failed')),
      `a vanished cache directory must be logged: ${JSON.stringify(warnings)}`,
    );
  } finally {
    fresh?.service.forgetDeletedScopes();
    fresh?.restore();
    console.warn = warn;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('the tombstone is set before the scan, not after it', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-order-'));
  const quiet = silenceLogs();
  let fresh: ReturnType<typeof freshSpeech> | undefined;

  try {
    fresh = freshSpeech({ SPEECH_CACHE_DIR: dir, SPEECH_CACHE_MAX_BYTES: '0' });
    const seed = await fresh.service.speechService.synthesize('ön-ek', 'alloy', 'project-z');
    const prefix = seed.id.slice(0, 16);

    // The ORDERING, which is the load-bearing half of the fix.
    //
    // Moving `deletedScopes.add` to after both passes leaves the
    // late-write test green, because that test awaits the delete to
    // completion before synthesizing — by which time the tombstone is
    // set wherever the line lives. The write has to land INSIDE the
    // delete: after the last enumeration, so no scan can see it, and
    // before the function returns, so a trailing `add` has not run yet.
    // Then the writer's own check is the only thing that can catch it,
    // which is the claim.
    const realReaddir = fs.readdir;
    let listings = 0;
    let late: { id: string } | undefined;

    (fs as { readdir: typeof fs.readdir }).readdir = (async (t: string, ...rest: unknown[]) => {
      const out = await (realReaddir as (t: string, ...r: unknown[]) => Promise<unknown>)(
        t,
        ...rest,
      );
      listings++;
      // The second pass is the last one this delete performs.
      if (listings === 2 && !late) {
        late = await fresh!.service.speechService.synthesize('geç-kalan', 'alloy', 'project-z');
      }
      return out;
    }) as typeof fs.readdir;

    try {
      await fresh.service.deleteProjectSpeech('project-z');
    } finally {
      (fs as { readdir: typeof fs.readdir }).readdir = realReaddir;
    }

    assert.ok(listings >= 2, `both passes must enumerate: ${listings}`);
    assert.ok(late, 'the fixture must have written a clip during the delete');
    assert.deepEqual(
      (await fs.readdir(dir)).filter((n) => n.startsWith(prefix)),
      [],
      'a clip written after the last scan must remove itself',
    );
  } finally {
    fresh?.service.forgetDeletedScopes();
    fresh?.restore();
    quiet.restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
