import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentProvider } from '../src/models';
import { runtimeRegistry } from '../src/runtime/runtime.registry';
import { toolRegistry } from '../src/tools/tool.registry';
import { roomEvents, RoomEvent } from '../src/events/room-events';
import { agentService } from '../src/services/agent.service';
import { projectService } from '../src/services/project.service';
import { orchestratorService } from '../src/services/orchestrator.service';
import { freshProject, recordingTool, resetRegistries, ScriptedRuntime } from './helpers/fixtures';

test('directed routing replies only to mentioned agents', async () => {
  resetRegistries();
  runtimeRegistry.register(new ScriptedRuntime(AgentProvider.ANTHROPIC));
  runtimeRegistry.register(new ScriptedRuntime(AgentProvider.GOOGLE));
  runtimeRegistry.register(new ScriptedRuntime(AgentProvider.OPENAI));

  const { projectId } = await freshProject({ agents: 4 });
  const result = await orchestratorService.dispatch(projectId, {
    content: '@Sonnet auth akışını yazar mısın?',
  });

  assert.deepEqual(result.turns.map((t) => t.agentName), ['Claude Sonnet']);
});

test('round robin rotates past an agent whose provider is down', async () => {
  resetRegistries();
  // Gemini's runtime always throws: a history-derived rotation would hand
  // it the floor forever, since a failed turn writes no message.
  runtimeRegistry.register(new ScriptedRuntime(AgentProvider.ANTHROPIC));
  runtimeRegistry.register(
    new ScriptedRuntime(AgentProvider.GOOGLE, Array.from({ length: 10 }, () => ({ throws: 'outage' }))),
  );
  runtimeRegistry.register(new ScriptedRuntime(AgentProvider.OPENAI));

  const { projectId } = await freshProject({ agents: 4 });
  const spoke: string[] = [];
  for (let i = 0; i < 5; i++) {
    const result = await orchestratorService.dispatch(projectId, { content: `soru ${i}` });
    spoke.push(result.turns[0].agentName);
  }

  assert.deepEqual(spoke, ['Claude Opus', 'Claude Sonnet', 'Gemini', 'GPT', 'Claude Opus']);
});

test('broadcast polls every active agent and isolates one that fails', async () => {
  resetRegistries();
  runtimeRegistry.register(new ScriptedRuntime(AgentProvider.ANTHROPIC));
  runtimeRegistry.register(
    new ScriptedRuntime(AgentProvider.GOOGLE, [{ throws: 'simulated outage' }]),
  );
  runtimeRegistry.register(new ScriptedRuntime(AgentProvider.OPENAI));

  const { projectId } = await freshProject({ agents: 4 });
  const result = await orchestratorService.dispatch(projectId, {
    content: 'herkes görüşünü söylesin',
    strategy: 'broadcast',
  });

  assert.equal(result.turns.length, 4);
  assert.equal(result.turns.filter((t) => t.status === 'spoke').length, 3);
  const failed = result.turns.find((t) => t.status === 'failed')!;
  assert.equal(failed.agentName, 'Gemini');
  assert.match(failed.error!, /simulated outage/);
});

test('a second concurrent dispatch is rejected rather than interleaved', async () => {
  resetRegistries();
  runtimeRegistry.register(new ScriptedRuntime(AgentProvider.ANTHROPIC));
  const { projectId } = await freshProject();

  const [first, second] = await Promise.allSettled([
    orchestratorService.dispatch(projectId, { content: 'A' }),
    orchestratorService.dispatch(projectId, { content: 'B' }),
  ]);

  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  assert.match((second as PromiseRejectedResult).reason.message, /already in flight/);
});

test('a room with no active agents refuses the dispatch with a usable message', async () => {
  resetRegistries();
  runtimeRegistry.register(new ScriptedRuntime(AgentProvider.ANTHROPIC));
  const { projectId, agents } = await freshProject();
  // Deactivating the only agent empties the roster.
  await agentService.update(agents[0].id, { isActive: false });

  await assert.rejects(
    () => orchestratorService.dispatch(projectId, { content: 'merhaba' }),
    /no active agents/,
  );
});

test('the tool loop feeds results back and writes only the final answer to the room', async () => {
  resetRegistries();
  const { calls, tool } = recordingTool('vault_read');
  toolRegistry.register(tool);

  const runtime = new ScriptedRuntime(AgentProvider.ANTHROPIC, [
    { content: 'Bakıyorum.', toolCalls: [{ id: 'c1', name: 'vault_read', arguments: { path: 'a.md' } }] },
    { content: 'Dosyada JWT stratejisi yazıyor.' },
  ]);
  runtimeRegistry.register(runtime);

  const { projectId } = await freshProject();
  const result = await orchestratorService.dispatch(projectId, { content: 'notu oku' });

  assert.deepEqual(calls, [{ path: 'a.md' }]);
  assert.equal(runtime.seen.length, 2, 'model called again with the tool result');
  assert.ok(
    runtime.seen[1].messages.some((m) => m.role === 'tool' && m.content.includes('result(')),
    'tool result reached the model',
  );
  // The preamble is kept, not dropped: it was already streamed to
  // watching clients as turn.delta, so discarding it meant an SSE viewer
  // and a REST caller saw different conversations.
  assert.match(result.turns[0].message!.content, /Bakıyorum\./);
  assert.match(result.turns[0].message!.content, /Dosyada JWT stratejisi yazıyor\./);

  // Tool chatter must not pollute the shared transcript.
  const room = await projectService.getRoom(projectId);
  assert.ok(room.messageHistory.every((m) => !m.content.includes('result(')));
  assert.deepEqual(result.turns[0].tools.map((t) => t.name), ['vault_read']);
});

test('a thrown tool becomes feedback the model can recover from', async () => {
  resetRegistries();
  toolRegistry.register({
    definition: { name: 'boom', description: 'fails', parameters: { type: 'object', properties: {} } },
    async execute() {
      throw new Error('patladı');
    },
  });

  const runtime = new ScriptedRuntime(AgentProvider.ANTHROPIC, [
    { content: 'Deniyorum.', toolCalls: [{ id: 'c1', name: 'boom', arguments: {} }] },
    { content: 'Araç çalışmadı, elimdekiyle cevaplıyorum.' },
  ]);
  runtimeRegistry.register(runtime);

  const { projectId } = await freshProject();
  const result = await orchestratorService.dispatch(projectId, { content: 'dene' });

  assert.equal(result.turns[0].status, 'spoke');
  assert.ok(runtime.seen[1].messages.some((m) => m.role === 'tool' && m.content.includes('patladı')));
  assert.equal(result.turns[0].tools[0].isError, true);
});

test('a hallucinated tool name lists the real tools instead of killing the turn', async () => {
  resetRegistries();
  toolRegistry.register(recordingTool('vault_read').tool);

  const runtime = new ScriptedRuntime(AgentProvider.ANTHROPIC, [
    { content: 'x', toolCalls: [{ id: 'c1', name: 'hayali_arac', arguments: {} }] },
    { content: 'Böyle bir araç yok.' },
  ]);
  runtimeRegistry.register(runtime);

  const { projectId } = await freshProject();
  const result = await orchestratorService.dispatch(projectId, { content: 'dene' });

  assert.equal(result.turns[0].status, 'spoke');
  const feedback = runtime.seen[1].messages.find((m) => m.role === 'tool')!;
  assert.match(feedback.content, /Unknown tool/);
  assert.match(feedback.content, /vault_read/, 'the model is told what it can actually call');
});

test('the iteration cap forbids tools on the final round so a looping model must answer', async () => {
  resetRegistries();
  toolRegistry.register(recordingTool('vault_read').tool);

  const runtime = new ScriptedRuntime(
    AgentProvider.ANTHROPIC,
    Array.from({ length: 20 }, () => ({
      content: 'again',
      toolCalls: [{ id: 'c', name: 'vault_read', arguments: { path: 'x.md' } }],
    })),
  );
  runtimeRegistry.register(runtime);

  const { projectId } = await freshProject();
  const result = await orchestratorService.dispatch(projectId, { content: 'infinite loop' });

  // Exactly the cap: an inequality would pass a regression that broke
  // the loop after a single call.
  assert.equal(runtime.seen.length, 6, 'maxToolIterations (5) + the forced final answer');

  const final = runtime.seen[runtime.seen.length - 1];
  // Tools stay declared and are forbidden instead. Dropping `tools`
  // while tool_use blocks remain in the history is rejected by Anthropic
  // and Google, which turned this safeguard into a failed turn.
  assert.ok(final.tools?.length, 'tools remain declared on the final round');
  assert.equal(final.toolChoice, 'none', 'and are forbidden rather than removed');
  assert.ok(
    final.messages.some((m) => m.role === 'tool'),
    'the history still carries tool results, which is why tools cannot simply be dropped',
  );

  assert.equal(result.turns[0].status, 'spoke');
});

test('a provider without tool_choice has tools dropped on the final round', async () => {
  resetRegistries();
  toolRegistry.register(recordingTool('vault_read').tool);

  // Ollama has no tool_choice, so forbidding is impossible and dropping
  // is the only thing that actually forces an answer. Claiming support
  // it does not have left the guard inert for that provider — and the
  // adapter test could not see it, because its if/else chain had no
  // branch for ollama.
  const runtime = new ScriptedRuntime(
    AgentProvider.OLLAMA,
    Array.from({ length: 20 }, () => ({
      content: 'again',
      toolCalls: [{ id: 'c', name: 'vault_read', arguments: { path: 'x.md' } }],
    })),
    false, // supportsToolChoice
  );
  runtimeRegistry.register(runtime);

  const { projectId, agents } = await freshProject();
  await agentService.update(agents[0].id, { provider: AgentProvider.OLLAMA });

  const result = await orchestratorService.dispatch(projectId, { content: 'loop' });

  const final = runtime.seen[runtime.seen.length - 1];
  assert.equal(final.tools, undefined, 'tools are dropped, since they cannot be forbidden');
  assert.equal(final.toolChoice, undefined);
  assert.ok(runtime.seen.length <= 6, `calls: ${runtime.seen.length}`);
  assert.equal(result.turns[0].status, 'spoke');
});

test('earlier rounds are allowed to call tools', async () => {
  resetRegistries();
  toolRegistry.register(recordingTool('vault_read').tool);
  runtimeRegistry.register(
    new ScriptedRuntime(AgentProvider.ANTHROPIC, [
      { content: 'Reading.', toolCalls: [{ id: 'c1', name: 'vault_read', arguments: { path: 'a.md' } }] },
      { content: 'Found it.' },
    ]),
  );

  const { projectId } = await freshProject();
  await orchestratorService.dispatch(projectId, { content: 'read the note' });

  const runtime = runtimeRegistry.get(AgentProvider.ANTHROPIC) as unknown as ScriptedRuntime;
  assert.equal(runtime.seen[0].toolChoice, 'auto');
});

test('a dispatch publishes turn, tool and message events in order', async () => {
  resetRegistries();
  toolRegistry.register(recordingTool('vault_read').tool);
  runtimeRegistry.register(
    new ScriptedRuntime(AgentProvider.ANTHROPIC, [
      { content: 'Bakıyorum.', toolCalls: [{ id: 'c1', name: 'vault_read', arguments: { path: 'a.md' } }] },
      { content: 'Buldum.' },
    ]),
  );

  const { projectId } = await freshProject();
  const events: RoomEvent[] = [];
  const unsubscribe = roomEvents.subscribe(projectId, (e) => events.push(e));
  await orchestratorService.dispatch(projectId, { content: 'notu oku' });
  unsubscribe();

  const types = events.map((e) => e.type);
  assert.ok(types.includes('message.created'));
  assert.ok(types.includes('turn.started'));
  assert.ok(types.includes('turn.delta'));
  assert.ok(types.includes('tool.called'));
  assert.ok(types.includes('tool.result'));
  assert.ok(types.includes('turn.completed'));
  assert.ok(types.includes('dispatch.finished'));
  assert.ok(
    types.indexOf('turn.started') < types.indexOf('tool.called'),
    'the floor is granted before the tool runs',
  );
});

test('lastSpeakerId is durable before the dispatch returns', async () => {
  resetRegistries();
  runtimeRegistry.register(new ScriptedRuntime(AgentProvider.ANTHROPIC));
  const { projectId, agents } = await freshProject();

  await orchestratorService.dispatch(projectId, { content: 'hello' });

  // Awaited when the floor is granted, because the next dispatch's
  // rotation reads it — not awaiting it put the round-robin guarantee
  // into a race, and that guarantee took two attempts to get right.
  const room = await projectService.getRoom(projectId, 0);
  assert.equal(room.lastSpeakerId, agents[0].id);
});

test('the floor is released eventually, not synchronously', async () => {
  resetRegistries();
  runtimeRegistry.register(new ScriptedRuntime(AgentProvider.ANTHROPIC));
  const { projectId, agents } = await freshProject();

  await orchestratorService.dispatch(projectId, { content: 'hello' });

  // The release is deliberately not awaited: awaiting a storage write
  // before releasing the dispatch lock let one wedged write return 409
  // for that room forever. The cost is that presence is eventual, so a
  // client reading in this instant may still see the last speaker.
  await new Promise((resolve) => setImmediate(resolve));

  const room = await projectService.getRoom(projectId, 0);
  assert.equal(room.activeSpeakerId, null, 'floor released');
  assert.equal(room.lastSpeakerId, agents[0].id, 'rotation state survives the release');
});

test('a wedged floor release cannot lock a room out', async () => {
  resetRegistries();
  runtimeRegistry.register(new ScriptedRuntime(AgentProvider.ANTHROPIC));
  const { projectId } = await freshProject();

  // A storage write that never settles. Awaiting this before deleting
  // the lock — and again at the end of runDispatch, which kept `finally`
  // from running at all — meant the next dispatch returned 409 for good.
  const real = projectService.setActiveSpeaker.bind(projectService);
  projectService.setActiveSpeaker = ((id: string, agentId: string | null) =>
    agentId === null ? new Promise(() => {}) : real(id, agentId)) as typeof real;

  try {
    await orchestratorService.dispatch(projectId, { content: 'first' });
    await assert.doesNotReject(
      () => orchestratorService.dispatch(projectId, { content: 'second' }),
      'the room is still usable',
    );
  } finally {
    projectService.setActiveSpeaker = real;
  }
});
