import { constants, promises as fs } from 'fs';
import type { FileHandle } from 'fs/promises';
import { randomUUID } from 'crypto';
import path from 'path';
import { env } from '../config/env';
import { AppError } from '../utils/app-error';

export interface VaultSearchHit {
  file: string;
  line: number;
  text: string;
}

/**
 * VaultService — bounded read/write access to a single vault directory.
 *
 * ## Threat model
 *
 * Agents are untrusted authors of paths. A prompt-injected agent will
 * deliberately craft malicious arguments, so every path it supplies is
 * treated as hostile input rather than a typo.
 *
 * A security review found three escapes in the first version of this
 * file, all of which are closed here and each of which now has a
 * regression test:
 *
 *   1. `resolveForWrite` realpath'd the nearest existing *ancestor* and
 *      then returned the un-resolved candidate, so a symlink at the
 *      final component was followed. `writeFile` through it escaped the
 *      vault entirely — and because `.json` was once a writable
 *      extension, an agent could rewrite the MCP server config and get
 *      arbitrary commands spawned on the next restart.
 *   2. `walk` skipped symlinked *directories* only incidentally
 *      (`Dirent.isDirectory()` is false for a symlink) while symlinked
 *      *files* fell straight into the extension branch, so `search` and
 *      `list` read through them.
 *   3. `read` applied no extension filter at all, so "a vault is notes"
 *      constrained writes but not reads.
 *
 * The containment that makes the rest meaningful lives one level up, in
 * VaultProvider: the vault root itself arrives from the API, so it is
 * confined to VAULT_BASE_DIR before a VaultService is ever constructed.
 */
export class VaultService {
  /** In-flight writes per absolute path; see serialize(). */
  private static readonly writeQueue = new Map<string, Promise<void>>();

  /** Extensions a vault may contain. Applied to reads as well as writes. */
  private static readonly READABLE = new Set(['.md', '.markdown', '.txt', '.canvas']);

  /**
   * Writable extensions, deliberately narrower than readable.
   *
   * `.json` is excluded: an agent that can write JSON into a directory
   * the operator syncs can rewrite configuration — the MCP server list
   * being the worst case, since its entries are handed to spawn().
   */
  private static readonly WRITABLE = new Set(['.md', '.markdown', '.txt']);

  /**
   * @param root    the vault directory, already confined once by VaultProvider
   * @param baseDir VAULT_BASE_DIR, re-checked on every operation
   *
   * Both boundaries are re-derived per call rather than trusted from
   * construction. A penetration test found why that matters: the
   * provider caches a VaultService per project, so `confine()` ran once
   * — and replacing the validated vault directory with a symlink
   * afterwards escaped, because this class only ever re-resolved its own
   * root. Obsidian vaults live on synced storage (Obsidian Sync,
   * iCloud, Dropbox) where another process manipulating the directory is
   * the normal case, not an exotic one.
   */
  constructor(
    private readonly root: string,
    private readonly baseDir: string | null = null,
  ) {}

  get rootPath(): string {
    return this.root;
  }

  async exists(): Promise<boolean> {
    try {
      const stat = await fs.stat(this.root);
      return stat.isDirectory();
    } catch {
      return false;
    }
  }

  async read(relativePath: string): Promise<string> {
    this.assertExtension(relativePath, VaultService.READABLE, 'read');
    const target = await this.resolveExisting(relativePath);

    // **Validate and use must be the same operation.**
    //
    // `resolveExisting` then `fs.stat(target)` then `fs.readFile(target)`
    // is three resolutions of one name, so the checks protect the name
    // and not the bytes. The vault's threat model is a synced folder with
    // another process writing to it, which is a process that can replace
    // any component of that path between any two of those calls — and
    // then the confinement check has been run against one file and the
    // read performed on another. Re-checking either side of the read
    // narrows the window; it does not close it.
    //
    // So the file is opened ONCE, with `O_NOFOLLOW` to refuse a symlink
    // at the final component, and every subsequent question is asked of
    // the DESCRIPTOR rather than of the name: `handle.stat()`, not
    // `fs.stat(target)`.
    //
    // `O_NOFOLLOW` covers only the last component; the directories above
    // it are handled by `resolveExisting`, and the residual race there is
    // documented at its definition.
    let handle: FileHandle;
    try {
      handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (err) {
      // ELOOP is the kernel refusing a symlink at the final component,
      // which is a containment refusal and not a missing file.
      if ((err as { code?: string }).code === 'ELOOP') {
        throw new AppError(`Refusing to read through a symlink: ${relativePath}`, 400);
      }
      throw err;
    }

    try {
      // Reject anything that is not a regular file: a FIFO would block
      // forever and a device node would read garbage. Asked of the
      // descriptor, so the answer describes what is about to be read.
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new AppError(`Not a regular file: ${relativePath}`, 400);
      }
      if (stat.size > env.vault.maxFileBytes) {
        throw new AppError(
          `${relativePath} is ${stat.size} bytes; the limit is ${env.vault.maxFileBytes}`,
          413,
        );
      }

      return await handle.readFile('utf-8');
    } finally {
      await handle.close();
    }
  }

  async write(relativePath: string, content: string): Promise<void> {
    const target = await this.resolveForWrite(relativePath);
    // Serialized with append on the same note, so a replace cannot land
    // between an append's read and its rename.
    await this.serialize(target, async () => {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await this.assertNotSymlink(target, relativePath);
      await this.writeAtomic(target, content);
    });
  }

  /**
   * Appends, creating the file when absent — the common "log a decision" case.
   *
   * Read-modify-write rather than appendFile, so this goes through the
   * same rename that closes the symlink window. That trade costs
   * `O_APPEND`'s atomicity, so it is bought back two ways:
   *
   *   - a read failure other than ENOENT aborts instead of being read as
   *     "the file is empty". Without that, one EIO turned a note holding
   *     every decision record into just the newest line — in the one
   *     tool whose description promises earlier content is never lost.
   *   - writes to the same note are serialized per path, because two
   *     concurrent appends would otherwise both read the old content and
   *     the second rename would discard the first entry entirely. For a
   *     decision log, losing an entry is worse than interleaving one.
   */
  async append(relativePath: string, content: string): Promise<void> {
    const target = await this.resolveForWrite(relativePath);
    await this.serialize(target, async () => {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await this.assertNotSymlink(target, relativePath);

      const existing = await fs.readFile(target, 'utf-8').catch((err: unknown) => {
        if ((err as { code?: string }).code === 'ENOENT') return '';
        throw err;
      });
      const addition = content.endsWith('\n') ? content : `${content}\n`;
      await this.writeAtomic(target, existing + addition);
    });
  }

  /**
   * Runs `work` with exclusive access to one path.
   *
   * A promise chain per path, which is enough because the vault is
   * reached from one process. The dispatch lock does not help here: it
   * is per project, and two projects can share a vault root under
   * VAULT_BASE_DIR.
   */
  private async serialize<T>(target: string, work: () => Promise<T>): Promise<T> {
    const previous = VaultService.writeQueue.get(target) ?? Promise.resolve();
    const run = previous.then(work, work);

    // Kept settled-only so a rejection does not poison the next caller.
    const chained = run.then(
      () => undefined,
      () => undefined,
    );
    VaultService.writeQueue.set(target, chained);
    try {
      return await run;
    } finally {
      // Release the key once this is the tail, so the map does not grow
      // one entry per note written for the life of the process.
      if (VaultService.writeQueue.get(target) === chained) {
        VaultService.writeQueue.delete(target);
      }
    }
  }

  /**
   * Writes via a fresh temp file and a rename.
   *
   * This is what actually closes the check-then-use window a penetration
   * test identified: between `assertNotSymlink` and a plain `writeFile`,
   * the target could be replaced with a symlink, and there is no
   * portable O_NOFOLLOW to prevent the write following it. `rename`
   * replaces the destination *entry* rather than writing through it, so
   * a symlink planted in that window is overwritten rather than
   * followed. It also means a reader never sees a half-written note.
   *
   * The temp name is unique per write, so two concurrent writes to the
   * same note cannot splice each other's bytes.
   */
  private async writeAtomic(target: string, content: string): Promise<void> {
    const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    // The existing file's permissions, so a note the operator made
    // private does not come back world-readable from the umask.
    const mode = await fs
      .stat(target)
      .then((stat: { mode: number }) => stat.mode & 0o777)
      .catch(() => undefined);

    try {
      await fs.writeFile(temp, content, { encoding: 'utf-8', flag: 'wx' });
      if (mode !== undefined) await fs.chmod(temp, mode);
      await fs.rename(temp, target);
    } catch (err) {
      await fs.rm(temp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  /** Lists note paths under an optional subfolder, relative to the vault root. */
  async list(subfolder = ''): Promise<string[]> {
    // The no-subfolder path used `this.root` directly and so never ran
    // the boundary check at all — which an adversarial test caught after
    // the read path was already fixed. Validating the root explicitly
    // means every entry point goes through the same gate.
    const root = await this.resolveRoot();
    const start = subfolder ? await this.resolveExisting(subfolder) : root;
    const found: string[] = [];
    await this.walk(start, found, 0);
    // Relative to the vault root, not to the subfolder: the tool schema
    // and this method both promise root-relative paths, and feeding a
    // subfolder-relative one back to vault_read gave "not found" — a
    // broken round trip in the documented workflow.
    return found.map((abs) => path.relative(root, abs)).sort();
  }

  /** Resolves and re-validates the vault root itself. */
  private async resolveRoot(): Promise<string> {
    const real = await fs.realpath(this.root).catch(() => {
      throw new AppError(`Vault directory not found: ${this.root}`, 404);
    });
    await this.assertInside(real, '.');
    return real;
  }

  /**
   * Plain substring search across note bodies.
   *
   * Bounded three ways, because the model chooses the arguments: hits
   * are clamped to a ceiling the model cannot raise, the walk is depth-
   * and count-limited, and oversized files are skipped rather than read.
   */
  async search(query: string, maxHits = env.vault.defaultHits): Promise<VaultSearchHit[]> {
    if (!query.trim()) throw new AppError('Search query must not be empty', 400);

    const limit = clamp(maxHits, 1, env.vault.maxHits);
    const needle = query.toLowerCase();
    const root = await this.resolveRoot();
    const files: string[] = [];
    await this.walk(root, files, 0);

    const hits: VaultSearchHit[] = [];
    for (const file of files) {
      if (hits.length >= limit) break;

      const stat = await fs.stat(file).catch(() => null);
      if (!stat?.isFile() || stat.size > env.vault.maxFileBytes) continue;

      const body = await fs.readFile(file, 'utf-8').catch(() => '');
      const lines = body.split('\n');
      for (let i = 0; i < lines.length && hits.length < limit; i++) {
        if (lines[i].toLowerCase().includes(needle)) {
          hits.push({
            file: path.relative(root, file),
            line: i + 1,
            text: lines[i].trim().slice(0, 200),
          });
        }
      }
    }
    return hits;
  }

  /* ---------------------------------------------------------------- */
  /* Path safety                                                       */
  /* ---------------------------------------------------------------- */

  /** Resolves a path that must already exist, and must be inside the vault. */
  private async resolveExisting(relativePath: string): Promise<string> {
    const candidate = this.join(relativePath);
    let real: string;
    try {
      real = await fs.realpath(candidate);
    } catch {
      throw new AppError(`Vault path not found: ${relativePath}`, 404);
    }
    await this.assertInside(real, relativePath);
    return real;
  }

  /**
   * Resolves a path for creation.
   *
   * The file may not exist, so containment is checked against the
   * nearest existing ancestor — and then, separately, the final
   * component is checked for being a symlink. Skipping that second step
   * is what let a write escape the vault.
   */
  private async resolveForWrite(relativePath: string): Promise<string> {
    this.assertExtension(relativePath, VaultService.WRITABLE, 'write');
    const candidate = this.join(relativePath);

    let ancestor = path.dirname(candidate);
    for (;;) {
      try {
        const real = await fs.realpath(ancestor);
        await this.assertInside(real, relativePath);
        break;
      } catch (err) {
        if (err instanceof AppError) throw err;
        const parent = path.dirname(ancestor);
        if (parent === ancestor) {
          throw new AppError(`Cannot resolve a writable location for ${relativePath}`, 400);
        }
        ancestor = parent;
      }
    }

    await this.assertNotSymlink(candidate, relativePath);
    return candidate;
  }

  /**
   * Refuses a final component that is a symlink.
   *
   * `lstat` does not follow, which is the whole point: `stat` would
   * report the target and tell us nothing about the link.
   */
  private async assertNotSymlink(target: string, original: string): Promise<void> {
    let stat;
    try {
      stat = await fs.lstat(target);
    } catch (err) {
      // ENOENT is the normal case: the note does not exist yet. Anything
      // else — ENOTDIR, EACCES, ELOOP — means the path is not what it
      // appears to be, and swallowing it would turn a filesystem oddity
      // into an unchecked write.
      if ((err as { code?: string }).code === 'ENOENT') return;
      throw new AppError(
        `Cannot inspect ${original}: ${(err as { code?: string }).code ?? 'unknown error'}`,
        400,
      );
    }

    if (stat.isSymbolicLink()) {
      throw new AppError(`Refusing to write through a symbolic link: ${original}`, 403);
    }
    if (!stat.isFile()) {
      throw new AppError(`Not a regular file: ${original}`, 400);
    }
    // Hard links are deliberately NOT refused here.
    //
    // lstat cannot tell an escaping link from two notes linked inside
    // the vault, so a link count over one blocked legitimate writes
    // permanently. writeAtomic already defeats the escape: rename
    // replaces the directory entry rather than writing through it, so
    // the outside inode is detached, not modified. Checking nlink as
    // well was redundant and harmful.
  }

  private assertExtension(relativePath: string, allowed: Set<string>, verb: string): void {
    const extension = path.extname(relativePath).toLowerCase();
    if (!allowed.has(extension)) {
      throw new AppError(
        `Refusing to ${verb} "${relativePath}": only ${[...allowed].join(', ')} files are allowed`,
        400,
      );
    }
  }

  private join(relativePath: string): string {
    if (!relativePath || path.isAbsolute(relativePath)) {
      throw new AppError('Vault paths must be relative to the vault root', 400);
    }
    // A NUL byte truncates the path at the syscall boundary, so a name
    // that passes these checks could still open a different file.
    if (relativePath.includes('\0')) {
      throw new AppError('Vault paths must not contain null bytes', 400);
    }
    return path.resolve(this.root, relativePath);
  }

  private async assertInside(target: string, original: string): Promise<void> {
    const realRoot = await fs.realpath(this.root).catch(() => this.root);

    if (!contains(realRoot, target)) {
      throw new AppError(`Path escapes the vault: ${original}`, 403);
    }

    // The outer boundary, re-checked rather than assumed. Without this,
    // a vault root swapped for a symlink after validation moved the
    // whole vault outside VAULT_BASE_DIR and every check above it still
    // passed, because they are all relative to the root.
    if (this.baseDir) {
      const realBase = await fs.realpath(this.baseDir).catch(() => this.baseDir);
      if (!contains(realBase, realRoot)) {
        throw new AppError(
          `The vault directory is no longer inside VAULT_BASE_DIR: ${this.root}`,
          403,
        );
      }
    }
  }

  /**
   * Collects note files, skipping Obsidian's own metadata directory.
   *
   * `entry.isFile()` is required rather than merely convenient: a
   * `Dirent` for a symlink answers false to both isDirectory() and
   * isFile(), so testing only for directories let symlinked files
   * through to be read.
   */
  private async walk(dir: string, out: string[], depth: number): Promise<void> {
    if (depth > env.vault.maxDepth || out.length >= env.vault.maxFiles) return;

    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (out.length >= env.vault.maxFiles) return;
      if (entry.name.startsWith('.')) continue; // .obsidian, .trash, .git

      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await this.walk(full, out, depth + 1);
      } else if (entry.isFile() && VaultService.READABLE.has(path.extname(entry.name).toLowerCase())) {
        out.push(full);
      }
    }
  }
}

/** True when `child` is `parent` or sits beneath it. */
function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(Math.trunc(value), min), max);
}
