/**
 * A minimal MCP server over stdio — the real protocol, not a stub.
 *
 * It deliberately answers tools/list slowly so a later, faster call can
 * overtake it. A client that correlated replies by arrival order instead
 * of by id would fail against this.
 */
let carry = '';
process.stdin.setEncoding('utf-8');
process.stdin.on('data', (chunk) => {
  carry += chunk;
  const lines = carry.split('\n');
  carry = lines.pop();

  for (const line of lines) {
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.method === 'notifications/initialized') continue;

    let result;
    if (message.method === 'initialize') {
      result = {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-obsidian', version: '1.0.0' },
      };
    } else if (message.method === 'tools/list') {
      result = {
        tools: [
          {
            name: 'search_notes',
            description: 'Search the vault',
            inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
          },
          { name: 'broken', description: 'Always errors', inputSchema: { type: 'object', properties: {} } },
        ],
      };
    } else if (message.method === 'tools/call') {
      if (message.params.name === 'broken') {
        reply({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'server exploded' } });
        continue;
      }
      result = {
        content: [
          { type: 'text', text: `found: ${message.params.arguments.q}` },
          { type: 'image', data: 'xxx' },
        ],
      };
    } else {
      result = {};
    }

    const delay = message.method === 'tools/list' ? 20 : 1;
    setTimeout(() => reply({ jsonrpc: '2.0', id: message.id, result }), delay);
  }
});

function reply(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}
