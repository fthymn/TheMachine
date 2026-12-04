/**
 * mcp.types.ts
 * ------------------------------------------------------------------
 * Model Context Protocol wire types — the subset The Machine speaks.
 *
 * MCP is JSON-RPC 2.0 over a transport. We implement the client half of
 * the handshake (`initialize` / `notifications/initialized`) plus tool
 * discovery and invocation, which is everything needed to borrow another
 * process's capabilities. Resources and prompts are deliberately out of
 * scope until something asks for them.
 */

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** A tool as advertised by an MCP server. */
export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

/** The content blocks an MCP tool call returns. */
export interface McpContentBlock {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface McpCallResult {
  content?: McpContentBlock[];
  isError?: boolean;
}

/** How to reach an MCP server. */
export type McpServerConfig =
  | { name: string; transport: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }
  | { name: string; transport: 'http'; url: string; headers?: Record<string, string> };

/**
 * IMcpTransport — the byte-level channel under the JSON-RPC client.
 * stdio and HTTP differ enough in framing that the client should not
 * care which one it has.
 */
export interface IMcpTransport {
  start(): Promise<void>;
  /**
   * Called when the transport dies on its own, with the reason.
   *
   * Not the same thing as `close()`, which is this side hanging up. A
   * server that exits, or that breaks the protocol badly enough to be
   * dropped, leaves its tools registered and its status reading
   * `connected: true` unless somebody is told — and then every later call
   * to one of those tools answers "transport not started", which is a
   * confusing way to say "that server is gone".
   *
   * Announced at most once, so a fault followed by the child's exit does
   * not withdraw the same tools twice.
   */
  onClose(handler: (reason: Error) => void): void;
  /** Sends a request and resolves with the matching response. */
  request(payload: JsonRpcRequest): Promise<JsonRpcResponse>;
  /** Fire-and-forget; notifications have no id and no reply. */
  notify(payload: JsonRpcNotification): Promise<void>;
  close(): Promise<void>;
}
