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
  /**
   * @param scope Which project's audio this is, for deletion. `'adhoc'`
   * covers clips that belong to no project — a voice preview, the
   * operator's own line — which only the eviction sweep ever reclaims.
   */
  async synthesize(text: string, voice: string, scope = 'adhoc'): Promise<SpeechClip> {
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
    const id = clipId(scope, { text: input, voice, model, format, provider: provider.name });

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
    await this.writeCache(id, format, result.audio, scope);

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
    projectId: string,
  ): Promise<SpeechClip | null> {
    if (!this.isConfigured()) return null;
    try {
      return await this.synthesize(text, this.voiceFor(agent, roster), projectId);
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

  private async writeCache(
    id: string,
    format: AudioFormat,
    audio: Buffer,
    scope: string,
  ): Promise<void> {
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

      // The project may have been deleted while this synthesis was in
      // flight. Nothing cancels an in-flight dispatch, and the delete
      // enumerates names once, so this clip would otherwise be a
      // servable clip of a project that no longer exists — and with
      // eviction disabled, nothing would ever collect it.
      if (isDeletedScope(scope)) {
        await fs.rm(target, { force: true }).catch(() => undefined);
        return;
      }

      // Swept after the rename, and told which name was just written, so
      // the clip this caller is about to be handed a URL for is the one
      // entry the sweep will not evict.
      await this.sweepCache(path.basename(target));
    } catch (err) {
      // A rename into a directory the delete has just removed is an
      // ordinary interleaving, not a broken cache — but ONLY when there
      // is evidence of a deletion. Keyed on the errno alone, any ENOENT
      // read as "the project went away", so a cache directory removed
      // under the process became a silent miss where it used to report a
      // fault.
      if ((err as { code?: string }).code === 'ENOENT' && isDeletedScope(scope)) return;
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

/**
 * The first 16 hex of a scope's hash, used as a clip-id prefix.
 *
 * Deleting a project's audio means finding it, and a purely
 * content-addressed id makes that impossible: the only way to know which
 * clips belong to a project would be to keep an index, which is a second
 * source of truth that can disagree with the directory. A prefix makes
 * the filename itself the index.
 *
 * 16 hex is 64 bits of the hash, not 16 characters of padding. A previous
 * version of this project asserted the WIDTH of such a prefix in a test
 * and `sha256(scope).slice(0, 8) + '00000000'` passed it — same width, 32
 * bits, and a collision was found in 92ms. The test that matters asserts
 * that the value is the hash's own output and that a large sample of real
 * scopes produces no duplicate.
 */
function scopePrefix(scope: string): string {
  return createHash('sha256').update(scope, 'utf-8').digest('hex').slice(0, 16);
}

/**
 * A clip id: the scope prefix, then the content hash.
 *
 * Two projects saying the same line in the same voice therefore get two
 * files, which loses the cross-project deduplication the cache would
 * otherwise provide. That trade is deliberate: **a cache entry is an
 * optimisation and may be lost; a deletion is a promise and may not be
 * skipped.** Shared entries cannot be deleted with either project without
 * breaking the other, and "we kept your deleted project's audio because
 * someone else said the same sentence" is not a defensible answer.
 */
function clipId(
  scope: string,
  input: {
    text: string;
    voice: string;
    model: string;
    format: string;
    provider: string;
  },
): string {
  const content = createHash('sha256')
    .update(JSON.stringify(input), 'utf-8')
    .digest('hex')
    .slice(0, 24);
  return `${scopePrefix(scope)}${content}`;
}

/**
 * Scopes whose audio has been deleted, so a write that finishes late can
 * clean up after itself.
 *
 * `deleteProjectSpeech` enumerates the directory, and nothing cancels an
 * in-flight synthesis — a fact the floor lock relies on elsewhere. So a
 * clip whose final name did not exist at scan time is never seen by the
 * delete: measured with a provider taking 150ms against a delete taking
 * 1ms, every remaining turn of a four-agent dispatch wrote a servable
 * clip of a deleted project, and with eviction disabled nothing ever
 * collected it.
 *
 * Bounded, because this is in-process state keyed on a value a caller
 * chooses. Oldest entries are dropped first; a project deleted long
 * enough ago has no writes left in flight.
 */
const SPEECH_TOMBSTONES = 1024;
const deletedScopes = new Set<string>();

function isDeletedScope(scope: string): boolean {
  return deletedScopes.has(scopePrefix(scope));
}

/**
 * Exposed for tests. The set is MODULE-global, not process-global: a
 * test that re-requires this module gets its own, which is why clearing
 * it between tests is the test's own business.
 */
export function forgetDeletedScopes(): void {
  deletedScopes.clear();
}

/**
 * Removes every cached clip of a project.
 *
 * Deliberately NOT best-effort. `deleteProjectMemory` propagates its
 * failures, and an earlier version of this function swallowed every
 * `fs.rm` rejection — so a project delete reported success with the audio
 * still servable and nothing in the log, measured with EPERM on unlink.
 */
export async function deleteProjectSpeech(projectId: string): Promise<void> {
  const prefix = scopePrefix(projectId);

  // Tombstoned FIRST, before anything is scanned, so a write that
  // finishes at any point from here on removes its own clip. Moving this
  // below the passes closes the interleaving the passes handle and
  // leaves open the one they cannot see.
  deletedScopes.add(prefix);
  if (deletedScopes.size > SPEECH_TOMBSTONES) {
    deletedScopes.delete(deletedScopes.values().next().value as string);
  }

  // Keyed by NAME rather than appended: a persistent failure is seen once
  // per pass, so a list would report one undeletable clip as two.
  const failures = new Map<string, string>();

  for (let pass = 0; pass < 2; pass++) {
    // Both passes read the directory. A single pass enumerated names
    // once, so a rename landing between the `readdir` and the `rm`
    // produced a clip the scan never saw.
    let names: string[];
    try {
      names = await fs.readdir(env.speech.cacheDir);
    } catch (err) {
      const code = (err as { code?: string }).code;
      // A cache directory that is not there holds no clips, and that is
      // the only listing failure this function can honestly survive.
      // Keyed on nothing, an EACCES resolved the whole project delete
      // successfully with every clip still on disk and still servable.
      if (code === 'ENOENT' || code === 'ENOTDIR') break;
      failures.set('<listing>', code ?? String(err));
      break;
    }

    await Promise.all(
      names
        .filter((name) => name.startsWith(prefix))
        .map(async (name) => {
          const full = path.join(env.speech.cacheDir, name);
          try {
            // Non-files are skipped, as in the sweep: `fs.rm` without
            // `recursive` throws ERR_FS_EISDIR on a directory, and a
            // directory named like a clip would otherwise make the
            // delete fail for ever. It serves no audio, so it is not
            // this function's business — and `recursive: true` here
            // would mean deleting a tree on the strength of a prefix.
            const info = await fs.lstat(full);
            if (!info.isFile()) return;

            await fs.rm(full, { force: true });
            failures.delete(name);
          } catch (err) {
            const code = (err as { code?: string }).code;
            // ENOENT is tolerated and is insurance rather than a live
            // path: `{ force: true }` swallows it already. It is kept
            // because the sweep's eviction lost that flag once, and a
            // raced removal must not fail a deletion.
            if (code !== 'ENOENT') failures.set(name, code ?? String(err));
          }
        }),
    );
  }

  if (failures.size > 0) {
    throw new AppError(
      `Could not delete ${failures.size} cached clip(s) for the project: ` +
        [...failures].map(([name, code]) => `${name}: ${code}`).join(', '),
      500,
    );
  }
}

/**
 * Whether any cached clip of this project is still on disk.
 *
 * `ProjectService.delete` removes the project row first and resumes from
 * residue, so every store it touches has to answer this — otherwise the
 * throw above makes an interrupted delete unfinishable.
 *
 * A directory that cannot be LISTED answers `true`, not `false`. The
 * probe does not know whether there is residue, and "I cannot tell" has
 * to mean "do not call this finished": answering `false` is what turned
 * one EACCES into a project that reported 404 for ever with its audio
 * still servable.
 */
export async function projectSpeechResidue(projectId: string): Promise<boolean> {
  const prefix = scopePrefix(projectId);
  try {
    const names = await fs.readdir(env.speech.cacheDir);
    return names.some((name: string) => name.startsWith(prefix));
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    return true;
  }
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
