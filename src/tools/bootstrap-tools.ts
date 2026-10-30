import { toolRegistry } from './tool.registry';
import { createVaultTools } from '../vault/vault.tools';
import { vaultProvider } from '../vault/vault.provider';
import { mcpManager } from '../mcp/mcp.manager';
import { createMemoryTools } from '../memory/memory.tools';

/**
 * Installs every capability agents can reach.
 *
 * Order matters: the built-in vault tools are registered first so they
 * exist even when no MCP server does, then MCP servers register theirs
 * on top. MCP tools are namespaced (`<server>__<tool>`), so a richer
 * Obsidian server adds to the built-ins rather than shadowing them, and
 * the model picks whichever its description fits.
 */
export async function bootstrapTools(): Promise<void> {
  toolRegistry.registerAll(createVaultTools((projectId) => vaultProvider.forProject(projectId)));
  toolRegistry.registerAll(createMemoryTools());
  await mcpManager.connectAll();
  console.log(`[Tools] ${toolRegistry.size} tool(s) available`);
}
