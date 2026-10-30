import { EntityId } from '../models';
import { ITool, ToolContext, ToolExecution } from '../tools/tool.types';
import { VaultService } from './vault.service';

/** Resolves the vault belonging to a room. See VaultProvider for why. */
export type VaultResolver = (projectId: EntityId) => Promise<VaultService>;

/**
 * vault.tools.ts
 * ------------------------------------------------------------------
 * The built-in vault capability set, exposed to agents as tools.
 *
 * These exist so The Machine works without an MCP server installed. An
 * Obsidian MCP server, when configured, registers its own richer tools
 * alongside these; the orchestrator treats both identically because both
 * are just `ITool`.
 *
 * Every tool returns prose rather than JSON. A model reads the result as
 * text either way, and prose carries the outcome ("wrote 12 lines to
 * decisions.md") more reliably than a status object it has to interpret.
 */
export function createVaultTools(resolve: VaultResolver): ITool[] {
  const read: ITool = {
    definition: {
      name: 'vault_read',
      description:
        'Read a note from the project vault. Use this before answering questions about ' +
        'project documentation, specs or past decisions.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Note path relative to the vault root, e.g. "specs/auth.md"' },
        },
        required: ['path'],
      },
    },
    async execute(args, ctx): Promise<ToolExecution> {
      const vault = await resolve(ctx.projectId);
      const body = await vault.read(String(args.path ?? ''));
      return { content: body || '(the note is empty)', isError: false };
    },
  };

  const write: ITool = {
    definition: {
      name: 'vault_write',
      description:
        'Create or overwrite a note in the project vault. Overwrites without warning — ' +
        'use vault_append to add to an existing note.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Note path relative to the vault root' },
          content: { type: 'string', description: 'Full markdown body of the note' },
        },
        required: ['path', 'content'],
      },
    },
    async execute(args, ctx): Promise<ToolExecution> {
      const vault = await resolve(ctx.projectId);
      const notePath = String(args.path ?? '');
      const content = String(args.content ?? '');
      await vault.write(notePath, stamp(content, ctx));
      return { content: `Wrote ${content.split('\n').length} lines to ${notePath}.`, isError: false };
    },
  };

  const append: ITool = {
    definition: {
      name: 'vault_append',
      description:
        'Append to a note, creating it if absent. Prefer this for logs, decision records ' +
        'and running notes so earlier content is never lost.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Note path relative to the vault root' },
          content: { type: 'string', description: 'Markdown to append' },
        },
        required: ['path', 'content'],
      },
    },
    async execute(args, ctx): Promise<ToolExecution> {
      const vault = await resolve(ctx.projectId);
      const notePath = String(args.path ?? '');
      await vault.append(notePath, stamp(String(args.content ?? ''), ctx));
      return { content: `Appended to ${notePath}.`, isError: false };
    },
  };

  const search: ITool = {
    definition: {
      name: 'vault_search',
      description:
        'Search note contents for a phrase. Returns file paths with matching lines. ' +
        'Use this to find where something is documented before reading whole notes.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text to search for' },
          maxHits: { type: 'number', description: 'Maximum matches to return (default 20)' },
        },
        required: ['query'],
      },
    },
    async execute(args, ctx): Promise<ToolExecution> {
      const vault = await resolve(ctx.projectId);
      const hits = await vault.search(String(args.query ?? ''), Number(args.maxHits) || 20);
      if (hits.length === 0) return { content: 'No matches found.', isError: false };
      return {
        content: hits.map((h) => `${h.file}:${h.line}  ${h.text}`).join('\n'),
        isError: false,
      };
    },
  };

  const list: ITool = {
    definition: {
      name: 'vault_list',
      description: 'List note paths in the vault, optionally under a subfolder.',
      parameters: {
        type: 'object',
        properties: {
          subfolder: { type: 'string', description: 'Optional subfolder to list under' },
        },
      },
    },
    async execute(args, ctx): Promise<ToolExecution> {
      const vault = await resolve(ctx.projectId);
      const files = await vault.list(String(args.subfolder ?? ''));
      return {
        content: files.length ? files.join('\n') : 'The vault has no notes yet.',
        isError: false,
      };
    },
  };

  return [read, write, append, search, list];
}

/**
 * Attribution footer. Without it a vault becomes a pile of notes with no
 * author, and in a room where four agents write, "who decided this?" is
 * the first question anyone asks.
 */
function stamp(content: string, ctx: ToolContext): string {
  return `${content}\n\n<!-- ${ctx.agentName} · ${new Date().toISOString()} -->`;
}
