import { promises as fs } from 'fs';
import path from 'path';
import { AppError } from '../utils/app-error';

export interface VaultSearchHit {
  file: string;
  line: number;
  text: string;
}

/**
 * VaultService — bounded read/write access to a single Obsidian vault
 * directory on the local filesystem.
 *
 * Security posture: agents are untrusted authors of paths. Every path a
 * model supplies is resolved against the vault root and then checked
 * with `realpath`, which collapses `..` segments *and* follows symlinks
 * — a symlinked note pointing at /etc/passwd would pass a naive string
 * prefix check. For files being created (which have no realpath yet) the
 * parent directory is checked instead.
 *
 * Writes are also restricted by extension: a vault is notes, and letting
 * an agent drop a .sh or .js into a directory the user syncs is a
 * different risk class than letting it write markdown.
 */
export class VaultService {
  private readonly allowedExtensions = new Set(['.md', '.markdown', '.txt', '.canvas', '.json']);

  constructor(private readonly root: string) {}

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
    const target = await this.resolveExisting(relativePath);
    return fs.readFile(target, 'utf-8');
  }

  async write(relativePath: string, content: string): Promise<void> {
    const target = await this.resolveForWrite(relativePath);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf-8');
  }

  /** Appends, creating the file when absent — the common "log a decision" case. */
  async append(relativePath: string, content: string): Promise<void> {
    const target = await this.resolveForWrite(relativePath);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.appendFile(target, content.endsWith('\n') ? content : `${content}\n`, 'utf-8');
  }

  /** Lists note paths under an optional subfolder, relative to the vault root. */
  async list(subfolder = ''): Promise<string[]> {
    const start = subfolder ? await this.resolveExisting(subfolder) : this.root;
    const found: string[] = [];
    await this.walk(start, found);
    return found.map((abs) => path.relative(this.root, abs)).sort();
  }

  /** Plain substring search across note bodies — no index, bounded by maxHits. */
  async search(query: string, maxHits = 20): Promise<VaultSearchHit[]> {
    if (!query.trim()) throw new AppError('Search query must not be empty', 400);

    const needle = query.toLowerCase();
    const files: string[] = [];
    await this.walk(this.root, files);

    const hits: VaultSearchHit[] = [];
    for (const file of files) {
      if (hits.length >= maxHits) break;
      const body = await fs.readFile(file, 'utf-8').catch(() => '');
      const lines = body.split('\n');
      for (let i = 0; i < lines.length && hits.length < maxHits; i++) {
        if (lines[i].toLowerCase().includes(needle)) {
          hits.push({
            file: path.relative(this.root, file),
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
   * Resolves a path for creation. The file may not exist, so the check
   * lands on the nearest existing ancestor directory.
   */
  private async resolveForWrite(relativePath: string): Promise<string> {
    const extension = path.extname(relativePath).toLowerCase();
    if (!this.allowedExtensions.has(extension)) {
      throw new AppError(
        `Refusing to write "${relativePath}": only ${[...this.allowedExtensions].join(', ')} files are allowed in the vault`,
        400,
      );
    }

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

    return candidate;
  }

  private join(relativePath: string): string {
    if (path.isAbsolute(relativePath)) {
      throw new AppError('Vault paths must be relative to the vault root', 400);
    }
    return path.resolve(this.root, relativePath);
  }

  private async assertInside(target: string, original: string): Promise<void> {
    const realRoot = await fs.realpath(this.root).catch(() => this.root);
    const relative = path.relative(realRoot, target);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new AppError(`Path escapes the vault: ${original}`, 403);
    }
  }

  /** Collects note files, skipping Obsidian's own metadata directory. */
  private async walk(dir: string, out: string[]): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue; // .obsidian, .trash, .git
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await this.walk(full, out);
      } else if (this.allowedExtensions.has(path.extname(entry.name).toLowerCase())) {
        out.push(full);
      }
    }
  }
}
