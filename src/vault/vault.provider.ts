import { EntityId } from '../models';
import { projectService } from '../services/project.service';
import { AppError } from '../utils/app-error';
import { VaultService } from './vault.service';

/**
 * VaultProvider — resolves the vault for a room, on demand.
 *
 * The tool registry is global but a vault is per-project: each project
 * carries its own `obsidianVaultPath`. Binding a tool to one vault at
 * registration time would mean either a registry per room, or every room
 * writing into the same vault. Resolving from `ctx.projectId` at call
 * time keeps one registry and still gives each room its own notes.
 *
 * Instances are cached per project because a VaultService is just a
 * validated root path — cheap to hold, wasteful to rebuild per call.
 */
class VaultProvider {
  private readonly cache = new Map<EntityId, VaultService>();

  async forProject(projectId: EntityId): Promise<VaultService> {
    const cached = this.cache.get(projectId);
    if (cached) return cached;

    const project = await projectService.getById(projectId);
    if (!project.obsidianVaultPath) {
      throw new AppError(
        `Project "${project.name}" has no obsidianVaultPath configured — ` +
          'set one before using vault tools.',
        400,
      );
    }

    const vault = new VaultService(project.obsidianVaultPath);
    if (!(await vault.exists())) {
      throw new AppError(
        `Vault directory does not exist: ${project.obsidianVaultPath}`,
        400,
      );
    }

    this.cache.set(projectId, vault);
    return vault;
  }

  /** Dropped when a project's vault path changes, so the next call re-reads it. */
  invalidate(projectId: EntityId): void {
    this.cache.delete(projectId);
  }
}

export const vaultProvider = new VaultProvider();
