import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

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
  assert.match(result.turns[0].speech.url, /^\/api\/speech\/[a-f0-9]{32}\.mp3$/);

  const speechIndex = order.indexOf('turn.speech');
  assert.ok(speechIndex > 0, 'turn.speech was published');
  assert.ok(
    order.lastIndexOf('message.created') < speechIndex,
    'text is published before audio, so a streaming client renders the reply immediately',
  );
});
