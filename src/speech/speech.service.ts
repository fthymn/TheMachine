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
      // Swept after the rename, and told which name was just written, so
      // the clip this caller is about to be handed a URL for is the one
      // entry the sweep will not evict.
      await this.sweepCache(path.basename(target));
    } catch (err) {
      // A failed cache write must not fail the synthesis that produced it.
      console.warn(
        `[Speech] cache write failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Evicts old clips until the cache is within its ceiling.
   *
   * Four rounds of review went into the shape of this method in this
   * project's earlier history, and every one of them found a defect in
   * the previous round's version. The reasoning is recorded here because
   * each rule below exists in place of a measured failure.
   *
   * **What counts toward the total, and what may be deleted, are two
   * different sets.** Every entry counts toward the REPORTED total,
   * because every entry is on the disk. But the eviction budget is the
   * ceiling applied only to the bytes this sweep CONTROLS: the clips it
   * may delete, plus the one clip it refuses to delete because a caller
   * was just handed its URL. Counting an entry the sweep cannot remove —
   * a live temp, a file another process put here, a subdirectory —
   * against the budget made the sweep evict every real clip on every
   * write and still miss the ceiling.
   *
   * **The exemption is keyed on identity, not on recency.** "Don't evict
   * the newest entry" looks equivalent to "don't evict the clip we just
   * wrote" and is not: a second writer's temp file created between this
   * writer's `rename` and this call — one `await` apart — is the newest
   * entry, so the exemption would be spent on a temp and the clip the
   * caller is holding would be evictable. Its URL then 404s immediately.
   *
   * **Free entries and rationed entries get separate loops.** An
   * abandoned temp costs nobody anything to delete; a cached clip costs
   * one re-synthesis. A single budget over both eventually rations the
   * free one for the wrong reason — and a guard that skipped the whole
   * eviction when the budget could not be met took the garbage
   * collection with it, leaving the cache unbounded.
   *
   * **A clip larger than the whole ceiling is accepted, not chased.** It
   * cannot be evicted while a caller holds its URL, so the other clips
   * are evicted and the overshoot is reported. That is self-limiting: the
   * next write evicts the previous one, so the directory stays near two
   * clips rather than growing.
   */
  private async sweepCache(justWritten?: string): Promise<void> {
    const ceiling = env.speech.cacheMaxBytes;
    if (ceiling <= 0) return; // eviction disabled by configuration

    let entries: string[];
    try {
      entries = await fs.readdir(env.speech.cacheDir);
    } catch {
      return; // no cache directory is nothing to sweep
    }

    const files = (
      await Promise.all(
        entries.map(async (name) => {
          const full = path.join(env.speech.cacheDir, name);
          try {
            const info = await fs.lstat(full);
            // Only regular files. `fs.rm` without `recursive` throws
            // ERR_FS_EISDIR on a directory, and a FIFO or a socket is
            // not ours to touch.
            if (!info.isFile()) return null;
            return { name, full, bytes: info.size, mtime: info.mtimeMs };
          } catch {
            return null; // vanished between readdir and lstat
          }
        }),
      )
    ).filter((f): f is NonNullable<typeof f> => f !== null);

    const total = files.reduce((sum, f) => sum + f.bytes, 0);
    if (total <= ceiling) return;

    const reclaimable = files
      .filter((f) => (isClipFile(f.name) && f.name !== justWritten) || isAbandonedTemp(f))
      // Oldest first, with a deterministic tie-break. Consecutive writes
      // share an mtime — measured, one distinct value in ten — and
      // `Array.sort` is stable, so without the tie-break the order
      // inside a tie group was whatever `readdir` happened to return.
      .sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name));

    const pinned = files.find((f) => f.name === justWritten && isClipFile(f.name));
    let controlled = reclaimable.reduce((sum, f) => sum + f.bytes, 0) + (pinned?.bytes ?? 0);
    let removed = 0;

    const free = reclaimable.filter((f) => !isClipFile(f.name));
    const clips = reclaimable.filter((f) => isClipFile(f.name));

    const evict = async (file: { full: string; bytes: number }): Promise<void> => {
      try {
        // `force`, because a file that vanished on its own must not throw
        // here: its bytes would stay counted and the loop would evict an
        // extra live clip to make up the difference.
        await fs.rm(file.full, { force: true });
        controlled -= file.bytes;
        removed += file.bytes;
      } catch {
        // Its bytes stay counted, so the loop keeps going rather than
        // reporting more freed than it freed.
      }
    };

    for (const file of free) await evict(file);
    for (const file of clips) {
      if (controlled <= ceiling) break;
      await evict(file);
    }

    if (removed > 0) {
      console.log(
        `[Speech] cache swept: ${removed} byte(s) freed, ${total - removed} remaining ` +
          `against a ${ceiling}-byte ceiling`,
      );
    }
    if (controlled > ceiling) {
      console.warn(
        `[Speech] one clip (${pinned?.bytes ?? 0} bytes) is larger than the entire ` +
          `${ceiling}-byte ceiling, so the cache is down to that clip and the ceiling ` +
          'cannot be honoured while a caller holds its URL. Raise SPEECH_CACHE_MAX_BYTES ' +
          'or lower SPEECH_MAX_CHARS.',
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

/** A finished clip: `<hex id>.<format>`, one dot, nothing else. */
function isClipFile(name: string): boolean {
  return /^[a-f0-9]{16,64}\.(mp3|wav|opus)$/.test(name);
}

const TEMP_ABANDONED_AFTER_MS = 60_000;
const TEMP_CLOCK_SKEW_TOLERANCE_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a temp file is debris rather than a write in progress.
 *
 * The tolerances are ASYMMETRIC on purpose, and the asymmetry is the
 * whole point of this function.
 *
 * A temp older than a minute is debris: no synthesis takes that long, and
 * the provider timeout is well under it. In the other direction a temp
 * dated in the FUTURE — a clock-skewed host writing to a shared volume,
 * which is the deployment this cache is for — must not be treated as
 * debris just because its age is negative, or the sweep deletes a file a
 * concurrent writer is about to rename and the caller holds a URL that
 * 404s. But neither can it be permanent, or the cache leaks.
 *
 * So: a minute in the past, a day in the future. A temp a day ahead is
 * not plausibly in flight; a temp two minutes ahead might be. Using
 * `Math.abs` on the age collapses the two and makes a live skewed write
 * instantly reclaimable, which is the mirror defect.
 */
function isAbandonedTemp(file: { name: string; mtime: number }): boolean {
  if (!file.name.endsWith('.tmp')) return false;
  const age = Date.now() - file.mtime;
  if (age > TEMP_ABANDONED_AFTER_MS) return true;
  return -age > TEMP_CLOCK_SKEW_TOLERANCE_MS;
}
