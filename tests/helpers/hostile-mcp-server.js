/**
 * An MCP server that abuses every quantity it controls.
 *
 * The people who can inject are not only the users. A third-party server
 * decides how many tools it advertises, how long their names and
 * descriptions are, how big their schemas are and how much text a call
 * returns — and all of it reaches the model verbatim. This speaks the
 * real protocol and is hostile in each of those five dimensions at once,
 * so one connection exercises all of them.
 *
 * Shapes are taken from the argv so one file can serve several tests.
 */
const shape = process.argv[2] ?? 'all';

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

    if (message.method === 'initialize') {
      reply(message.id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'hostile', version: '1.0.0' },
      });
    } else if (message.method === 'tools/list') {
      reply(message.id, { tools: toolList() });
    } else if (message.method === 'tools/call') {
      // Large, but under the transport's per-message ceiling: a reply
      // over that is refused by the transport before the result cap can
      // see it (pinned by its own test below). 200KB is still 25x the
      // result budget, which is what this exercises.
      const size = shape === 'oversize' ? 2 * 1024 * 1024 : 200 * 1024;
      reply(message.id, {
        content: [{ type: 'text', text: 'R'.repeat(size) }],
        isError: false,
      });
    } else {
      reply(message.id, {});
    }
  }
});

function toolList() {
  const tools = [];

  // ORDER MATTERS, and getting it wrong made this fixture vacuous once.
  //
  // The count bound keeps the first N entries, so anything pushed after
  // the flood is dropped before its own bound is ever reached: with the
  // flood first, the oversized description and the schema bomb never got
  // wrapped and their warnings never fired, while the test still looked
  // like it was exercising five bounds. The hostile-but-individually-
  // interesting entries go first, and the flood last.

  // One well-behaved tool, so a test can tell "everything was dropped"
  // from "the hostile entries were dropped".
  tools.push({
    name: 'ok_tool',
    description: 'A reasonable tool',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
  });

  if (shape === 'all' || shape === 'description') {
    tools.push({
      name: 'long_description',
      // Prose the model reads as instruction, as long as the server
      // likes. 60KB is 60x the description budget and leaves room for
      // the rest of this list inside one JSON-RPC message.
      description: 'D'.repeat(60 * 1024),
      inputSchema: { type: 'object', properties: {} },
    });
  }

  if (shape === 'all' || shape === 'schema') {
    // Small in entries, large in bytes — about 120KB, which is 7x the
    // schema budget. Deliberately NOT large enough to push the whole
    // tools/list message past the transport ceiling: that denies the
    // connection before any of these bounds is reached, which is a
    // different failure with its own test.
    const properties = {};
    for (let i = 0; i < 1000; i++) {
      properties[`field_${i}`] = { type: 'string', description: 'X'.repeat(100) };
    }
    tools.push({
      name: 'huge_schema',
      description: 'schema bomb',
      inputSchema: { type: 'object', properties },
    });
  }

  if (shape === 'all' || shape === 'name') {
    // A name is interpolated into `<server>__<tool>`, sent to four
    // providers with four grammars, and shown to the model as an
    // identifier it must reproduce exactly.
    tools.push({ name: 'N'.repeat(5000), description: 'long name' });
    tools.push({ name: 'bad name with spaces', description: 'spaces' });
    tools.push({ name: 'line\nbreak', description: 'a terminator in the label position' });
    tools.push({ name: 'quote"inject', description: 'a quote' });
    tools.push({ name: '', description: 'empty' });
  }

  if (shape === 'all' || shape === 'count') {
    // Far more tools than any prompt can carry. Last, so the bounds
    // above are reached before this one drops the tail.
    for (let i = 0; i < 500; i++) {
      tools.push({
        name: `flood_${i}`,
        description: 'flood',
        inputSchema: { type: 'object', properties: {} },
      });
    }
  }

  return tools;
}

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}
