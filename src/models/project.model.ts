import { BaseEntity, EntityId } from './common.types';

/**
 * Project — the top-level unit of work inside The Machine.
 * `obsidianVaultPath` will be consumed by the Obsidian MCP bridge
 * in a later sprint; kept nullable until a vault is linked.
 */
export interface Project extends BaseEntity {
  name: string;
  description: string;
  /** Absolute or vault-relative path used by the Obsidian MCP integration. */
  obsidianVaultPath: string | null;
  /** The team currently assigned to this project (null until assigned). */
  teamId: EntityId | null;
}

export interface CreateProjectDTO {
  name: string;
  description?: string;
  obsidianVaultPath?: string | null;
}

export type UpdateProjectDTO = Partial<CreateProjectDTO>;
