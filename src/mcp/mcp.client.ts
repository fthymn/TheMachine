import { env } from '../config/env';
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
  private closeHandler: ((reason: Error) => void) | null = null;
  private nextId = 1;

  constructor(private readonly config: McpServerConfig) {}

  get name(): string {
    return this.config.name;
  }

  /**
   * Registers a handler for the transport dying under us.
   *
   * The handler is kept HERE rather than handed straight to a transport,
   * because the transport is created inside `connect()` — so a caller
   * doing the natural thing (register, then connect) would have attached
   * it to nothing. It is re-attached on every connect, which is also what
   * makes it survive a reconnect.
   */
  onClose(handler: (reason: Error) => void): void {
    this.closeHandler = handler;
    this.transport?.onClose(handler);
  }

  /** Connects, performs the MCP handshake, and returns the server's tools. */
  async connect(): Promise<ITool[]> {
    this.transport = this.createTransport();
    if (this.closeHandler) this.transport.onClose(this.closeHandler);
    await this.transport.start();

    await this.call('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      clientInfo: { name: 'the-machine', version: '0.1.0' },
    });

    // The spec requires this notification before any other request.
    await this.transport.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });

    const listed = (await this.call('tools/list', {})) as { tools?: McpToolDescriptor[] };
    const advertised = listed.tools ?? [];

    // A server does not get to decide how much of the prompt it occupies.
    //
    // Every tool it advertises becomes a definition in every dispatch for
    // every agent, so an unbounded list is an unbounded prompt — and the
    // provider rejects the request long before the model does anything
    // useful with it. Dropped entries are named in the log rather than
    // disappearing, because a server whose tools are missing is otherwise
    // indistinguishable from a server that is not running.
    const usable = advertised.filter((descriptor) => this.isUsable(descriptor));
    const kept = usable.slice(0, env.mcp.maxToolsPerServer);
    if (kept.length < advertised.length) {
      console.warn(
        JSON.stringify({
          at: new Date().toISOString(),
          level: 'warn',
          event: 'mcp.tools.dropped',
          server: this.config.name,
          advertised: advertised.length,
          unusable: advertised.length - usable.length,
          overLimit: Math.max(0, usable.length - env.mcp.maxToolsPerServer),
          limit: env.mcp.maxToolsPerServer,
        }),
      );
    }

    return kept.map((descriptor) => this.wrap(descriptor));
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

  /**
   * Whether a descriptor can be offered to a provider at all.
   *
   * A tool NAME is not free text: it is interpolated into
   * `<server>__<tool>`, sent to four different providers each with its own
   * grammar for it, and shown to the model as an identifier it is
   * expected to reproduce exactly. A name carrying a line break, a quote
   * or a thousand characters is not a tool this system can offer, so it
   * is refused rather than mangled into something that half works.
   */
  private isUsable(descriptor: McpToolDescriptor): boolean {
    const name = descriptor?.name;
    if (typeof name !== 'string' || name.length === 0) return false;
    if (name.length > env.mcp.maxToolNameChars) return false;
    // The intersection of what the four providers accept.
    return /^[A-Za-z0-9_-]+$/.test(name);
  }

  /**
   * The server's input schema, or a permissive stand-in if it is too big.
   *
   * Measured as the JSON it will become, because that is what is sent to
   * the provider — a schema can be small in entries and enormous in
   * bytes (deep nesting, long enum lists, embedded documentation).
   */
  private boundedSchema(descriptor: McpToolDescriptor): ToolDefinition['parameters'] {
    const schema = descriptor.inputSchema ?? { type: 'object', properties: {} };
    let size: number;
    try {
      size = Buffer.byteLength(JSON.stringify(schema) ?? '', 'utf-8');
    } catch {
      // A circular or otherwise unserialisable schema cannot be sent at
      // all, and it is a server's structure, not ours, so it does not
      // get to throw inside a dispatch.
      size = Number.POSITIVE_INFINITY;
    }

    if (size <= env.mcp.maxSchemaBytes) return schema;

    console.warn(
      JSON.stringify({
        at: new Date().toISOString(),
        level: 'warn',
        event: 'mcp.schema.replaced',
        server: this.config.name,
        tool: descriptor.name,
        bytes: Number.isFinite(size) ? size : null,
        limit: env.mcp.maxSchemaBytes,
      }),
    );
    return { type: 'object', properties: {} };
  }

  /** Adapts an MCP tool descriptor into one of The Machine's tools. */
  private wrap(descriptor: McpToolDescriptor): ITool {
    const definition: ToolDefinition = {
      name: `${this.config.name}__${descriptor.name}`,
      // Truncated, and marked as truncated. A description is prose the
      // server chooses and the model reads as instruction, so its length
      // is somebody else's decision about this prompt.
      description: cap(
        descriptor.description ?? `${descriptor.name} (via ${this.config.name})`,
        env.mcp.maxDescriptionChars,
      ),
      // A server may omit the schema; providers still require an object.
      //
      // An oversized schema is replaced wholesale rather than trimmed:
      // half a JSON Schema is not a schema, and a permissive object at
      // least lets the tool be called. The refusal is logged with the
      // size so it is diagnosable.
      parameters: this.boundedSchema(descriptor),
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
            // Bounded, and marked when it is cut. A tool result is the
            // largest thing a server controls and it goes straight into
            // the next prompt; an unbounded one spends the context
            // window on a single call, and silently truncating it would
            // let a server make the model believe a file ended where it
            // did not.
            content: cap(flatten(result), env.mcp.maxResultChars),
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
/**
 * Truncates to a character budget, saying so in the text.
 *
 * The marker matters: a result cut without one is a lie about what the
 * server returned, and the model cannot tell the difference between a
 * file that ended and a file that was trimmed.
 */
function cap(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const marker = `\n[... truncated at ${limit} characters]`;
  return value.slice(0, Math.max(0, limit - marker.length)) + marker;
}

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
