import { ITool, ToolContext, ToolExecution } from '../tools/tool.types';
import { ToolDefinition } from '../runtime/runtime.types';
import { HttpTransport } from './http.transport';
import { StdioTransport } from './stdio.transport';
import {
  IMcpTransport,
  McpCallResult,
  McpServerConfig,
  McpToolDescriptor,
} from './mcp.types';

/**
 * McpClient — the client half of the Model Context Protocol.
 *
 * Implementing this rather than a direct Obsidian integration is the
 * leverage: every MCP server ever written becomes reachable through the
 * same code. Obsidian is simply the first one plugged in.
 *
 * Discovered tools are namespaced `<server>__<tool>` so two servers that
 * both expose `search` don't collide, and so a disconnecting server can
 * have all of its tools withdrawn by prefix.
 *
 * ## Scoping, and its limit
 *
 * One client serves every project, and the room scope is passed with
 * each call as `_meta`. A server that reads it can isolate per project;
 * a server that ignores it cannot be made to. So an MCP server shared
 * across projects is as isolated as that server chooses to be — unlike
 * the built-in vault and memory tools, which enforce the scope here.
 * Deployments that need hard isolation should run one server per
 * project, which this class supports by construction.
 */
export class McpClient {
  private transport: IMcpTransport | null = null;
  private nextId = 1;

  constructor(private readonly config: McpServerConfig) {}

  get name(): string {
    return this.config.name;
  }

  /** Connects, performs the MCP handshake, and returns the server's tools. */
  async connect(): Promise<ITool[]> {
    this.transport = this.createTransport();
    await this.transport.start();

    await this.call('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      clientInfo: { name: 'the-machine', version: '0.1.0' },
    });

    // The spec requires this notification before any other request.
    await this.transport.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });

    const listed = (await this.call('tools/list', {})) as { tools?: McpToolDescriptor[] };
    return (listed.tools ?? []).map((descriptor) => this.wrap(descriptor));
  }

  async disconnect(): Promise<void> {
    await this.transport?.close();
    this.transport = null;
  }

  /** Issues a JSON-RPC request and unwraps errors into exceptions. */
  private async call(method: string, params: unknown): Promise<unknown> {
    if (!this.transport) throw new Error(`MCP client "${this.name}" is not connected`);

    const response = await this.transport.request({
      jsonrpc: '2.0',
      id: this.nextId++,
      method,
      params,
    });

    if (response.error) {
      throw new Error(`MCP ${method} failed: ${response.error.message}`);
    }
    return response.result ?? {};
  }

  /** Adapts an MCP tool descriptor into one of The Machine's tools. */
  private wrap(descriptor: McpToolDescriptor): ITool {
    const definition: ToolDefinition = {
      name: `${this.config.name}__${descriptor.name}`,
      description: descriptor.description ?? `${descriptor.name} (via ${this.config.name})`,
      // A server may omit the schema; providers still require an object.
      parameters: descriptor.inputSchema ?? { type: 'object', properties: {} },
    };

    const client = this;
    return {
      definition,
      async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecution> {
        try {
          const result = (await client.call('tools/call', {
            name: descriptor.name,
            // The room scope travels with the call.
            //
            // It used to be discarded, so one process-wide server served
            // every project: the built-in vault and memory tools scope by
            // ctx.projectId, but an MCP-backed tool operated on whatever
            // the model named, across projects. A server that honours
            // `_meta` can now scope itself; one that ignores it is no
            // worse off than before, and the limitation is documented
            // rather than invisible.
            arguments: args,
            _meta: {
              'the-machine/projectId': ctx.projectId,
              'the-machine/agentId': ctx.agentId,
              'the-machine/agentName': ctx.agentName,
            },
          })) as McpCallResult;

          return {
            content: flatten(result),
            isError: Boolean(result.isError),
          };
        } catch (err) {
          return {
            content: err instanceof Error ? err.message : String(err),
            isError: true,
          };
        }
      },
    };
  }

  private createTransport(): IMcpTransport {
    if (this.config.transport === 'stdio') {
      return new StdioTransport(this.config.command, this.config.args, this.config.env);
    }
    return new HttpTransport(this.config.url, this.config.headers);
  }
}

/**
 * MCP returns an array of typed content blocks. Models want text, so
 * text blocks are concatenated and anything else is described rather
 * than dropped silently — a model that receives nothing assumes the tool
 * did nothing.
 */
function flatten(result: McpCallResult): string {
  const blocks = result.content ?? [];
  if (blocks.length === 0) return '(tool returned no content)';

  return blocks
    .map((block) =>
      block.type === 'text' ? (block.text ?? '') : `[${block.type} content omitted]`,
    )
    .join('\n')
    .trim();
}
