import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';

/**
 * A fake provider that speaks all four vendors' real wire formats.
 *
 * Mock objects would only prove the adapters call the methods we told
 * them to. This proves they parse what the vendors actually send —
 * including that an SSE line can arrive split across TCP chunks, which
 * is the bug class that framing code exists to prevent.
 */

/** The last body each endpoint received, for asserting on request shape. */
export const lastRequest = new Map<string, Record<string, unknown>>();

/**
 * Scenario switch, so one server can also produce the failures a real
 * provider produces: a stream cut before its terminal event, two tool
 * calls at once, and HTTP errors on either side of the 500 boundary.
 */
export type Scenario =
  | 'normal'
  | 'truncated'
  | 'parallel-tools'
  | 'http-400'
  | 'http-500'
  /** Gemini 2.5 reasoning parts, which are not the agent's reply. */
  | 'thinking';
export const control = { scenario: 'normal' as Scenario };

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk: Buffer | string) => (raw += chunk));
    req.on('end', () => resolve(raw ? JSON.parse(raw) : {}));
  });
}

function json(res: ServerResponse, payload: unknown): void {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

/** Writes lines, deliberately cutting one in half across two writes. */
function chunked(res: ServerResponse, lines: string[], contentType: string): void {
  res.writeHead(200, { 'Content-Type': contentType });
  const blob = `${lines.join('\n')}\n`;
  const cut = Math.floor(blob.length / 2);
  res.write(blob.slice(0, cut));
  setTimeout(() => {
    res.write(blob.slice(cut));
    res.end();
  }, 5);
}

export function startMockProvider(
  port: number,
  onRequest?: (url: string) => void,
): Promise<Server> {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '';
    onRequest?.(url);
    const payload = await readBody(req);
    const wantsTools = JSON.stringify(payload).includes('"vault_read"');

    if (control.scenario === 'http-400') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'bad request from upstream' } }));
    }
    if (control.scenario === 'http-500') {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      return res.end('upstream unavailable');
    }

    const truncated = control.scenario === 'truncated';
    const parallel = control.scenario === 'parallel-tools';

    /* --- Anthropic: system is top-level, content is a block array --- */
    if (url.startsWith('/v1/messages')) {
      lastRequest.set('anthropic', payload);
      if (!payload.stream) {
        return json(res, {
          model: 'claude-x',
          stop_reason: wantsTools ? 'tool_use' : 'end_turn',
          usage: { input_tokens: 11, output_tokens: 22 },
          content: wantsTools
            ? [
                { type: 'text', text: 'Reading.' },
                { type: 'tool_use', id: 'toolu_1', name: 'vault_read', input: { path: 'a.md' } },
              ]
            : [{ type: 'text', text: 'Hello.' }],
        });
      }
      if (truncated) {
        // 200 and headers, then a stream that stops without message_stop.
        return chunked(
          res,
          [
            'data: {"type":"message_start","message":{"usage":{"input_tokens":11}}}',
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"half a sen"}}',
          ],
          'text/event-stream',
        );
      }
      if (parallel) {
        return chunked(
          res,
          [
            'data: {"type":"message_start","message":{"model":"claude-resolved","usage":{"input_tokens":11}}}',
            'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"vault_read","input":{}}}',
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.md\\"}"}}',
            'data: {"type":"content_block_stop","index":0}',
            'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t2","name":"vault_read","input":{}}}',
            'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"b.md\\"}"}}',
            'data: {"type":"content_block_stop","index":1}',
            'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}',
            'data: {"type":"message_stop"}',
          ],
          'text/event-stream',
        );
      }
      return chunked(
        res,
        wantsTools
          ? [
              'data: {"type":"message_start","message":{"usage":{"input_tokens":11}}}',
              'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_9","name":"vault_read","input":{}}}',
              // Arguments arrive as JSON fragments that must be concatenated.
              'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"pa"}}',
              'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"th\\":\\"notes/x.md\\"}"}}',
              'data: {"type":"content_block_stop","index":0}',
              'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":7}}',
              'data: {"type":"message_stop"}',
            ]
          : [
              'data: {"type":"message_start","message":{"usage":{"input_tokens":11}}}',
              'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}',
              'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}',
              'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"."}}',
              'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":22}}',
              'data: {"type":"message_stop"}',
            ],
        'text/event-stream',
      );
    }

    /* --- OpenAI: system is a message, tool args are a JSON string --- */
    if (url.startsWith('/v1/chat/completions')) {
      lastRequest.set('openai', payload);
      if (!payload.stream) {
        return json(res, {
          model: 'gpt-x',
          usage: { prompt_tokens: 11, completion_tokens: 22 },
          choices: [
            {
              finish_reason: wantsTools ? 'tool_calls' : 'stop',
              message: wantsTools
                ? {
                    content: null,
                    tool_calls: [
                      { id: 'call_1', type: 'function', function: { name: 'vault_read', arguments: '{"path":"a.md"}' } },
                    ],
                  }
                : { content: 'Hello.' },
            },
          ],
        });
      }
      if (truncated) {
        return chunked(
          res,
          ['data: {"choices":[{"delta":{"content":"half a sen"}}]}'],
          'text/event-stream',
        );
      }
      if (parallel) {
        return chunked(
          res,
          [
            'data: {"model":"gpt-resolved","choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"vault_read","arguments":"{\\"path\\":\\"a.md\\"}"}},{"index":1,"id":"c2","function":{"name":"vault_read","arguments":"{\\"path\\":\\"b.md\\"}"}}]}}]}',
            'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
            'data: {"usage":{"prompt_tokens":11,"completion_tokens":9},"choices":[]}',
            'data: [DONE]',
          ],
          'text/event-stream',
        );
      }
      return chunked(
        res,
        wantsTools
          ? [
              // The tool *name* is also split across fragments.
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_7","function":{"name":"vault_","arguments":""}}]}}]}',
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read","arguments":"{\\"path\\":"}}]}}]}',
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"notes/x.md\\"}"}}]},"finish_reason":"tool_calls"}]}',
              'data: {"usage":{"prompt_tokens":11,"completion_tokens":7},"choices":[]}',
              'data: [DONE]',
            ]
          : [
              'data: {"choices":[{"delta":{"content":"Hel"}}]}',
              'data: {"choices":[{"delta":{"content":"lo"}}]}',
              'data: {"choices":[{"delta":{"content":"."},"finish_reason":"stop"}]}',
              'data: {"usage":{"prompt_tokens":11,"completion_tokens":22},"choices":[]}',
              'data: [DONE]',
            ],
        'text/event-stream',
      );
    }

    /* --- Google: contents/parts, assistant role is "model" --- */
    if (url.includes(':generateContent') || url.includes(':streamGenerateContent')) {
      lastRequest.set('google', payload);
      if (url.includes('streamGenerateContent')) {
        if (control.scenario === 'thinking') {
          return chunked(
            res,
            [
              'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"INTERNAL REASONING"}]}}]}',
              'data: {"candidates":[{"content":{"parts":[{"text":"Hello."}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":11,"candidatesTokenCount":22}}',
            ],
            'text/event-stream',
          );
        }
        if (truncated) {
          return chunked(
            res,
            ['data: {"candidates":[{"content":{"parts":[{"text":"half a sen"}]}}]}'],
            'text/event-stream',
          );
        }
        if (parallel) {
          return chunked(
            res,
            [
              'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"vault_read","args":{"path":"a.md"}}},{"functionCall":{"name":"vault_read","args":{"path":"b.md"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":11,"candidatesTokenCount":9}}',
            ],
            'text/event-stream',
          );
        }
        return chunked(
          res,
          wantsTools
            ? [
                'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"vault_read","args":{"path":"notes/x.md"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":11,"candidatesTokenCount":7}}',
              ]
            : [
                'data: {"candidates":[{"content":{"parts":[{"text":"Hel"}]}}]}',
                'data: {"candidates":[{"content":{"parts":[{"text":"lo"}]}}]}',
                'data: {"candidates":[{"content":{"parts":[{"text":"."}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":11,"candidatesTokenCount":22}}',
              ],
          'text/event-stream',
        );
      }
      if (control.scenario === 'thinking') {
        return json(res, {
          usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 22 },
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  { thought: true, text: 'INTERNAL REASONING' },
                  { text: 'Hello.' },
                ],
              },
            },
          ],
        });
      }
      return json(res, {
        usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 22 },
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: wantsTools
                ? [{ text: 'Reading.' }, { functionCall: { name: 'vault_read', args: { path: 'a.md' } } }]
                : [{ text: 'Hello.' }],
            },
          },
        ],
      });
    }

    /* --- Ollama: NDJSON, not SSE --- */
    if (url.startsWith('/api/chat')) {
      lastRequest.set('ollama', payload);
      if (!payload.stream) {
        return json(res, {
          model: 'llama-x', done_reason: 'stop', prompt_eval_count: 11, eval_count: 22,
          message: wantsTools
            ? { content: '', tool_calls: [{ function: { name: 'vault_read', arguments: { path: 'a.md' } } }] }
            : { content: 'Hello.' },
        });
      }
      if (truncated) {
        return chunked(res, ['{"message":{"content":"half a sen"}}'], 'application/x-ndjson');
      }
      if (parallel) {
        return chunked(
          res,
          [
            '{"model":"llama-resolved","message":{"content":"","tool_calls":[{"function":{"name":"vault_read","arguments":{"path":"a.md"}}}]}}',
            '{"message":{"content":"","tool_calls":[{"function":{"name":"vault_read","arguments":{"path":"b.md"}}}]}}',
            '{"done":true,"done_reason":"stop","prompt_eval_count":11,"eval_count":9}',
          ],
          'application/x-ndjson',
        );
      }
      return chunked(
        res,
        wantsTools
          ? [
              '{"message":{"content":"","tool_calls":[{"function":{"name":"vault_read","arguments":{"path":"notes/x.md"}}}]}}',
              '{"done":true,"done_reason":"stop","prompt_eval_count":11,"eval_count":7}',
            ]
          : [
              '{"message":{"content":"Hel"}}',
              '{"message":{"content":"lo"}}',
              '{"message":{"content":"."}}',
              '{"done":true,"done_reason":"stop","prompt_eval_count":11,"eval_count":22}',
            ],
        'application/x-ndjson',
      );
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}
