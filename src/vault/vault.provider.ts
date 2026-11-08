import { promises as fs } from 'fs';
import path from 'path';
import { env } from '../config/env';
import { EntityId } from '../models';
import { projectService } from '../services/project.service';
import { AppError } from '../utils/app-error';
import { VaultService } from './vault.service';

/**
 * VaultProvider — resolves the vault for a room, on demand, and confines
 * it to a configured base directory.
 *
 * ## Why the base directory exists
 *
 * `obsidianVaultPath` arrives from the API. Every path check inside
 * VaultService is relative to the vault root, so a client-supplied root
 * made all of them vacuous: creating a project with
 * `{"obsidianVaultPath": "/"}` turned `vault_read` into an
 * arbitrary-file-read primitive, and a prompt-injected agent could reach
 * /proc/self/environ — which on this server holds API_TOKEN and every
 * provider key. A security review confirmed it against a running build.
 *
 * So a vault root is only accepted if it resolves inside VAULT_BASE_DIR.
 * With that unset, vault tools stay unavailable: refusing the capability
 * is the correct failure, and trusting the path is not an option.
 *
 * Instances are cached per project because a VaultService is just a
 * validated root path — cheap to hold, wasteful to rebuild per call.
 */
class VaultProvider {
  private readonly cache = new Map<EntityId, VaultService>();

  /** True when a base directory is configured, i.e. vaults can be used at all. */
  isConfigured(): boolean {
    return Boolean(env.vault.baseDir);
  }

  async forProject(projectId: EntityId): Promise<VaultService> {
    const cached = this.cache.get(projectId);
    if (cached) return cached;

    if (!this.isConfigured()) {
      throw new AppError(
        'Vault access is unavailable: VAULT_BASE_DIR is not configured. ' +
          'Set it to the directory that contains your vaults.',
        503,
      );
    }

    const project = await projectService.getById(projectId);
    if (!project.obsidianVaultPath) {
      throw new AppError(
        `Project "${project.name}" has no obsidianVaultPath configured — ` +
          'set one before using vault tools.',
        400,
      );
    }

    const root = await this.confine(project.obsidianVaultPath);
    // The base directory travels with the vault so the outer boundary is
    // re-checked on every operation, not only here: this instance is
    // cached, and the directory it points at can change underneath it.
    const vault = new VaultService(root, env.vault.baseDir);
    this.cache.set(projectId, vault);
    return vault;
  }

  /**
   * Validates a vault path against the base directory.
   *
   * Exposed so a project can be rejected at create/update time rather
   * than only when an agent first reaches for a tool — a bad path should
   * be a 400 on the request that set it, not a confusing tool error
   * three turns into a conversation.
   */
  async confine(vaultPath: string): Promise<string> {
    const baseDir = env.vault.baseDir;
    if (!baseDir) {
      throw new AppError('VAULT_BASE_DIR is not configured', 503);
    }
    if (vaultPath.includes('\0')) {
      throw new AppError('Vault path must not contain null bytes', 400);
    }

    const realBase = await fs.realpath(baseDir).catch(() => {
      throw new AppError(`VAULT_BASE_DIR does not exist: ${baseDir}`, 500);
    });

    // Resolved against the base, so a relative path means "inside it"
    // and an absolute path is checked rather than trusted.
    const candidate = path.resolve(realBase, vaultPath);
    const real = await fs.realpath(candidate).catch(() => {
      throw new AppError(`Vault directory does not exist: ${vaultPath}`, 400);
    });

    const relative = path.relative(realBase, real);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new AppError(
        `Vault path must be inside VAULT_BASE_DIR: ${vaultPath}`,
        403,
      );
    }

    const stat = await fs.stat(real);
    if (!stat.isDirectory()) {
      throw new AppError(`Vault path is not a directory: ${vaultPath}`, 400);
    }

    return real;
  }

  /** Dropped when a project's vault path changes, so the next call re-validates. */
  invalidate(projectId: EntityId): void {
    this.cache.delete(projectId);
  }
}

export const vaultProvider = new VaultProvider();
