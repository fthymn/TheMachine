import { promises as fs } from 'fs';
import { env } from '../config/env';
import { toolRegistry } from '../tools/tool.registry';
import { McpClient } from './mcp.client';
import { McpServerConfig } from './mcp.types';

interface ServerStatus {
  name: string;
  transport: string;
  connected: boolean;
  toolCount: number;
  error: string | null;
}

/**
 * McpManager — connects the configured MCP servers at boot and
 * registers whatever tools they advertise.
 *
 * A server that fails to start is reported, not fatal. The whole point
 * of borrowing capabilities from other processes is that they are other
 * processes: one of them being absent, crashed or mid-upgrade must leave
 * the room running with the tools that did connect.
 */
class McpManager {
  private readonly clients = new Map<string, McpClient>();
  private readonly statuses = new Map<string, ServerStatus>();

  async connectAll(): Promise<void> {
    const configs = await this.loadConfigs();
    if (configs.length === 0) {
      console.log('[MCP] No servers configured');
      return;
    }

    await Promise.all(configs.map((config) => this.connectOne(config)));
  }

  private async connectOne(config: McpServerConfig): Promise<void> {
    const client = new McpClient(config);
    // Registered BEFORE connecting, so a server that dies during the
    // handshake is reported the same way as one that dies an hour later.
    client.onClose((reason) => this.onTransportClose(config, reason));
    try {
      const tools = await client.connect();
      toolRegistry.registerAll(tools);
      this.clients.set(config.name, client);
      this.statuses.set(config.name, {
        name: config.name,
        transport: config.transport,
        connected: true,
        toolCount: tools.length,
        error: null,
      });
      console.log(`[MCP] ${config.name}: ${tools.length} tool(s) registered`);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.statuses.set(config.name, {
        name: config.name,
        transport: config.transport,
        connected: false,
        toolCount: 0,
        error: reason,
      });
      console.warn(`[MCP] ${config.name} unavailable: ${reason}`);
      await client.disconnect().catch(() => undefined);
    }
  }

  /**
   * A server died on its own: withdraw its tools and say so.
   *
   * Without this, a transport that failed left its tools registered and
   * its status reading `connected: true`, so every dispatch kept offering
   * them to every agent and every call answered "MCP transport not
   * started" — a confusing way to say "that server is gone". The status
   * endpoint said the server was fine.
   *
   * Deliberately NOT a reconnect. Retrying a server that just broke the
   * protocol, inside a dispatch, is how one bad server becomes a loop;
   * reconnecting is an operator action (`disconnect` then `connectAll`).
   * This only makes the failure visible and stops advertising what is not
   * there.
   */
  private onTransportClose(config: McpServerConfig, reason: Error): void {
    toolRegistry.unregisterPrefix(`${config.name}__`);
    this.clients.delete(config.name);
    this.statuses.set(config.name, {
      name: config.name,
      transport: config.transport,
      connected: false,
      toolCount: 0,
      error: reason.message,
    });
    console.warn(
      JSON.stringify({
        at: new Date().toISOString(),
        level: 'warn',
        event: 'mcp.server.closed',
        server: config.name,
        error: reason.message,
      }),
    );
  }

  /** Withdraws a server's tools and stops it. */
  async disconnect(name: string): Promise<void> {
    const client = this.clients.get(name);
    if (!client) return;
    toolRegistry.unregisterPrefix(`${name}__`);
    await client.disconnect();
    this.clients.delete(name);
    this.statuses.delete(name);
  }

  async disconnectAll(): Promise<void> {
    await Promise.all([...this.clients.keys()].map((name) => this.disconnect(name)));
  }

  status(): ServerStatus[] {
    return [...this.statuses.values()];
  }

  /**
   * Config comes from a JSON file rather than environment variables:
   * a server definition is a command plus an argument array plus its own
   * environment, which does not survive being flattened into a string.
   * The format matches the `mcpServers` object other MCP hosts use, so
   * an existing config can be pointed at directly.
   */
  private async loadConfigs(): Promise<McpServerConfig[]> {
    const file = env.mcp.configPath;
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf-8');
    } catch {
      return [];
    }

    try {
      const parsed = JSON.parse(raw) as {
        mcpServers?: Record<string, Omit<McpServerConfig, 'name'> & { command?: string; url?: string }>;
      };
      return Object.entries(parsed.mcpServers ?? {}).map(([name, entry]) => {
        const transport = entry.transport ?? (entry.url ? 'http' : 'stdio');
        if (transport === 'http') {
          const config: McpServerConfig = {
            name,
            transport: 'http',
            url: String(entry.url),
          };
          const headers = (entry as { headers?: Record<string, string> }).headers;
          if (headers) config.headers = headers;
          return config;
        }
        return {
          name,
          transport: 'stdio' as const,
          command: String(entry.command),
          args: (entry as { args?: string[] }).args ?? [],
          env: (entry as { env?: Record<string, string> }).env ?? {},
        };
      });
    } catch (err) {
      console.warn(
        `[MCP] Could not parse ${file}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }
}

export const mcpManager = new McpManager();
