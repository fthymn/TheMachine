import { promises as fs } from 'fs';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { env } from '../config/env';
import { Agent, EntityId } from '../models';
import { AppError } from '../utils/app-error';
import { speechRegistry } from './speech.registry';
import { AudioFormat, SpeechProviderName } from './speech.types';

export interface SpeechClip {
  /** Content hash: the cache key and the URL segment clients fetch. */
  id: string;
  format: AudioFormat;
  byteLength: number
  voice: string;
  provider: SpeechProviderName;
  /** Relative API path the client plays. */
  url: string;
  /** True when this came from cache rather than the provider. */
  cached: boolean;
}

/**
 * SpeechService — turns an agent's words into audio a client can play.
 *
 * ## Why the server does not publish into the LiveKit room
 *
 * Getting audio into a LiveKit room from a server means publishing a
 * WebRTC track, which needs either LiveKit's native server SDK or a
 * configured Ingress endpoint. The SDK is a native dependency — a
 * different weight class from the HTTP calls every other integration
 * here makes — and Ingress is deployment configuration this code cannot
 * assume.
 *
 * So the division is: the server synthesizes and serves audio; the
 * client plays it, in sync with the transcript it is already streaming
 * over SSE. That is a real architectural choice with a real trade-off —
 * a second human joining the room over LiveKit hears the operator but
 * not the agents, because agent audio is client-side playback rather
 * than a published track. Naming it is better than shipping something
 * that looks like room audio and is not. Server-side publishing becomes
 * a contained change here once an Ingress exists.
 *
 * ## Caching
 *
 * Clips are keyed by a hash of text + voice + model + format. Agents
 * repeat themselves — greetings, acknowledgements, restated
 * constraints — and synthesis is billed per character, so an identical
 * line is never paid for twice.
 */
export class SpeechService {
  get enabled(): boolean {
    return env.speech.enabled;
  }

  isConfigured(): boolean {
    return this.enabled && speechRegistry.get(env.speech.provider).isConfigured();
  }

  /**
   * Assigns each agent its own voice, by position in the roster.
   *
   * Four agents arguing in one room are unusable if they sound alike, so
   * voice is derived from roster index rather than left to configuration
   * — a deterministic assignment that is stable across restarts.
   */
  voiceFor(agent: Agent, roster: Agent[]): string {
    const voices = speechRegistry.get(env.speech.provider).defaultVoices();
    const index = roster.findIndex((a) => a.id === agent.id);

    // An agent outside the roster used to collapse to index 0 — the
    // first agent's voice — which is precisely the "two agents sound
    // alike" failure this method exists to prevent. A hash of its id
    // gives it a stable voice of its own instead.
    if (index < 0) return voices[hashToIndex(agent.id, voices.length)];

    return voices[index % voices.length];
  }

  /** Synthesizes text, returning a cached clip when one exists. */
  async synthesize(text: string, voice: string): Promise<SpeechClip> {
    if (!this.enabled) {
      throw new AppError('Speech is disabled on this deployment', 503);
    }

    const trimmed = text.trim();
    if (!trimmed) throw new AppError('Nothing to synthesize: text was empty', 400);

    // Long turns are truncated rather than refused: a clipped reply the
    // operator can hear beats a silent one, and the full text is in the
    // transcript beside it.
    const input =
      trimmed.length > env.speech.maxChars
        ? `${trimmed.slice(0, env.speech.maxChars)}…`
        : trimmed;

    const provider = speechRegistry.get(env.speech.provider);
    const model = env.speech.model;
    const format = env.speech.format;
    const id = clipId({ text: input, voice, model, format, provider: provider.name });

    const cachedBytes = await this.readCache(id, format);
    if (cachedBytes) {
      return {
        id,
        format,
        byteLength: cachedBytes.byteLength,
        voice,
        provider: provider.name,
        url: `/api/speech/${id}.${format}`,
        cached: true,
      };
    }

    const result = await provider.synthesize({ text: input, voice, model, format });
    await this.writeCache(id, format, result.audio);

    return {
      id,
      format,
      byteLength: result.byteLength,
      voice,
      provider: result.provider,
      url: `/api/speech/${id}.${format}`,
      cached: false,
    };
  }

  /**
   * Best-effort synthesis for a room turn. Returns null instead of
   * throwing: like memory, speech is an enrichment — a room must keep
   * working when a voice provider is down or unconfigured.
   */
  async speakForAgent(
    agent: Agent,
    roster: Agent[],
    text: string,
  ): Promise<SpeechClip | null> {
    if (!this.isConfigured()) return null;
    try {
      return await this.synthesize(text, this.voiceFor(agent, roster));
    } catch (err) {
      console.warn(
        `[Speech] ${agent.name} not synthesized: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  /** Reads a cached clip for serving over HTTP. */
  async read(id: EntityId, format: AudioFormat): Promise<Buffer> {
    const bytes = await this.readCache(id, format);
    if (!bytes) throw new AppError(`Audio clip not found: ${id}`, 404);
    return bytes;
  }

  private async readCache(id: string, format: AudioFormat): Promise<Buffer | null> {
    // cachePath validates the id and throws a 400 for a malformed one.
    // Catching that alongside a cache miss reported "not found" for what
    // is actually a bad request — no bypass, but the wrong status.
    const target = this.cachePath(id, format);
    try {
      return await fs.readFile(target);
    } catch {
      return null;
    }
  }

  private async writeCache(id: string, format: AudioFormat, audio: Buffer): Promise<void> {
    const target = this.cachePath(id, format);
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      // Temp file then rename, so a client never reads a half-written
      // clip. The temp name is unique per write: it used to be derived
      // from the content-addressed target, so two rooms synthesizing the
      // same line — the repetition this cache exists for — wrote to one
      // temp path and could rename a spliced file into place, cached
      // permanently behind an immutable URL.
      const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
      await fs.writeFile(temp, audio);
      await fs.rename(temp, target);
    } catch (err) {
      // A failed cache write must not fail the synthesis that produced it.
      console.warn(
        `[Speech] cache write failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Ids are hex hashes, so a client-supplied id cannot escape the cache directory. */
  private cachePath(id: string, format: AudioFormat): string {
    if (!/^[a-f0-9]{16,64}$/.test(id)) {
      throw new AppError(`Invalid audio clip id: ${id}`, 400);
    }
    return path.join(env.speech.cacheDir, `${id}.${format}`);
  }
}

export const speechService = new SpeechService();

/** Stable, well-distributed index from an id (FNV-1a). */
function hashToIndex(value: string, buckets: number): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % buckets;
}

function clipId(input: {
  text: string;
  voice: string;
  model: string;
  format: string;
  provider: string;
}): string {
  return createHash('sha256')
    .update(JSON.stringify(input), 'utf-8')
    .digest('hex')
    .slice(0, 32);
}
