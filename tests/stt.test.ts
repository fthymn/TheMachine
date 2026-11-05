import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';

const PORT = 4511;
process.env.STT_ENABLED = 'true';
process.env.STT_PROVIDER = 'openai';
process.env.OPENAI_API_KEY = 'test';
process.env.OPENAI_BASE_URL = `http://127.0.0.1:${PORT}`;
process.env.STT_LOCAL_BASE_URL = `http://127.0.0.1:${PORT}`;

/* eslint-disable @typescript-eslint/no-require-imports */
// Required after the env is set, because config reads it at import time.
const { sttService } = require('../src/speech/stt.service');
const { LocalWhisperSttProvider } = require('../src/speech/adapters/local-whisper.stt');
const { AgentProvider } = require('../src/models');

import type { Agent } from '../src/models';
import type { ISpeechToTextProvider, TranscriptionResult } from '../src/speech/stt.types';

/** Captures the raw multipart body so the encoding can be asserted. */
const seen: Array<{ url: string; contentType: string; body: string }> = [];
let mode: 'ok' | 'silence' | 'fail' = 'ok';

function startWhisperServer(): Promise<Server> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({
        url: req.url ?? '',
        contentType: String(req.headers['content-type'] ?? ''),
        body: Buffer.concat(chunks).toString('latin1'),
      });

      if (mode === 'fail') {
        res.writeHead(500);
        return res.end('whisper exploded');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          text: mode === 'silence' ? '   ' : '@Sonnet auth akışını yazar mısın',
          language: 'turkish',
          duration: 3.2,
        }),
      );
    });
  });
  return new Promise((resolve) => server.listen(PORT, () => resolve(server)));
}

function roster(): Agent[] {
  return [
    ['Claude Opus', 'Software Architect'],
    ['Claude Sonnet', 'Lead Developer'],
  ].map(([name, title], i) => ({
    id: `a${i}`, name, title, backstory: 'b',
    provider: AgentProvider.ANTHROPIC, modelName: 'm', isActive: true,
    createdAt: '', updatedAt: '',
  }));
}

const WAV = Buffer.from('RIFF....WAVEfake-audio-bytes');

let server: Server;
before(async () => {
  server = await startWhisperServer();
});
after(() => server.close());

test('a recording is transcribed and the result normalized', async () => {
  mode = 'ok';
  seen.length = 0;
  const result: TranscriptionResult = await sttService.transcribe(WAV, 'audio/wav');

  assert.match(result.text, /auth akışını/);
  assert.equal(result.provider, 'openai');
  assert.equal(result.language, 'turkish');
  assert.equal(result.durationSeconds, 3.2);
  assert.match(seen[0].url, /\/v1\/audio\/transcriptions/);
});

test('the upload is multipart with a boundary fetch generated itself', async () => {
  mode = 'ok';
  seen.length = 0;
  await sttService.transcribe(WAV, 'audio/wav');

  assert.match(seen[0].contentType, /^multipart\/form-data; boundary=/,
    'setting Content-Type by hand would omit the boundary and look like bad audio');
  assert.match(seen[0].body, /name="file"/);
  assert.match(seen[0].body, /filename="recording\.wav"/,
    'the extension is how the API picks a decoder');
  assert.match(seen[0].body, /fake-audio-bytes/, 'the bytes survived encoding');
});

test('the content type decides the filename extension', async () => {
  for (const [contentType, extension] of [
    ['audio/mpeg', 'mp3'],
    ['audio/x-m4a', 'm4a'],
    ['audio/webm;codecs=opus', 'webm'],
    ['AUDIO/WAV', 'wav'],
  ]) {
    mode = 'ok';
    seen.length = 0;
    await sttService.transcribe(WAV, contentType);
    assert.match(seen[0].body, new RegExp(`filename="recording\\.${extension}"`), contentType);
  }
});

test('agent names are sent as recognition vocabulary', async () => {
  mode = 'ok';
  seen.length = 0;
  await sttService.transcribe(WAV, 'audio/wav', roster());

  assert.match(seen[0].body, /name="prompt"/);
  assert.match(seen[0].body, /Claude Sonnet \(Lead Developer\)/,
    'without this, "Sonnet" comes back misspelled and the @mention silently stops routing');
});

test('an unsupported audio type is refused before a provider is called', async () => {
  seen.length = 0;
  await assert.rejects(() => sttService.transcribe(WAV, 'video/mp4'), /Unsupported audio type/);
  await assert.rejects(() => sttService.transcribe(WAV, 'application/json'), /Unsupported/);
  assert.equal(seen.length, 0, 'no paid call was made');
});

test('an empty or oversized body is refused with a clear message', async () => {
  await assert.rejects(() => sttService.transcribe(Buffer.alloc(0), 'audio/wav'), /empty/);
  await assert.rejects(
    () => sttService.transcribe(Buffer.alloc(26 * 1024 * 1024), 'audio/wav'),
    /the limit is/,
  );
});

test('silence is an error, not an empty room message', async () => {
  mode = 'silence';
  await assert.rejects(
    () => sttService.transcribe(WAV, 'audio/wav'),
    /No speech was detected/,
    'posting "" into the room would be worse than failing',
  );
});

test('a provider failure surfaces rather than degrading to silence', async () => {
  mode = 'fail';
  await assert.rejects(() => sttService.transcribe(WAV, 'audio/wav'), /provider returned 500/);
  // Unlike synthesis: if transcription fails the room has no idea what
  // the operator said, so the client must be able to tell them.
});

test('the local provider speaks the same wire format on its own base URL', async () => {
  mode = 'ok';
  seen.length = 0;
  const provider: ISpeechToTextProvider = new LocalWhisperSttProvider();
  assert.equal(provider.isConfigured(), true);

  const result = await provider.transcribe({
    audio: WAV, filename: 'recording.wav', contentType: 'audio/wav',
  });
  assert.equal(result.provider, 'local-whisper');
  assert.match(seen[0].url, /\/v1\/audio\/transcriptions/);
  assert.match(seen[0].contentType, /^multipart\/form-data/);
});

test('status reports both directions separately', () => {
  const statuses = sttService.status() as Array<{ provider: string; configured: boolean }>;
  assert.equal(statuses.find((s) => s.provider === 'openai')!.configured, true);
  assert.ok(statuses.some((s) => s.provider === 'local-whisper'));
});
