import {
  IMcpTransport,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
} from './mcp.types';

/**
 * HttpTransport — MCP over a single HTTP endpoint.
 *
 * Each JSON-RPC message is one POST, so there is no framing or id
 * correlation to do: the reply to a request is that request's response
 * body. Notifications are posted and the body discarded.
 */
export class HttpTransport implements IMcpTransport {
  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string> = {},
    private readonly timeoutMs = 30_000,
  ) {}

  async start(): Promise<void> {
    // Nothing to set up — the first request opens the connection.
  }

  async request(payload: JsonRpcRequest): Promise<JsonRpcResponse> {
    const response = await this.post(payload);
    const text = await response.text();
    if (!text) {
      throw new Error(`MCP request "${payload.method}" returned an empty body`);
    }
    return JSON.parse(text) as JsonRpcResponse;
  }

  async notify(payload: JsonRpcNotification): Promise<void> {
    await this.post(payload);
  }

  /**
   * Nothing to announce, and that is a property of the transport.
   *
   * HTTP has no connection to die: every request stands alone, so a
   * server that has gone away is discovered by the next request failing,
   * not by a close. Recorded as a deliberate no-op rather than left
   * unimplemented, because "this interface method does nothing here" and
   * "somebody forgot" look identical otherwise.
   */
  onClose(): void {
    // See above.
  }

  async close(): Promise<void> {
    // Stateless.
  }

  private async post(payload: unknown): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(this.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...this.headers,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`MCP server returned ${response.status}`);
      }
      return response;
    } finally {
      clearTimeout(timer);
    }
  }
}
