import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTranscript, extractMentions } from '../src/utils/transcript';
import { AgentProvider, Agent } from '../src/models';
import { message } from './helpers/fixtures';

function agent(id: string, name: string, title: string): Agent {
  return {
    id, name, title, backstory: 'bs',
    provider: AgentProvider.ANTHROPIC, modelName: 'm', isActive: true,
    createdAt: '', updatedAt: '',
  };
}

const sonnet = agent('a2', 'Claude Sonnet', 'Lead Developer');
const opus = agent('a1', 'Claude Opus', 'Software Architect');
const names = new Map([
  ['a1', 'Claude Opus (Software Architect)'],
  ['a2', 'Claude Sonnet (Lead Developer)'],
  ['human', 'Operator (Human)'],
]);

test('extractMentions ignores email addresses', () => {
  assert.deepEqual(extractMentions('@Sonnet ve @Opus bakar mı? ops@acme.com'), ['sonnet', 'opus']);
  assert.deepEqual(extractMentions('Bunu ops@acme.com adresine gönder'), []);
});

test('extractMentions handles punctuation and parentheses', () => {
  assert.deepEqual(extractMentions('@Gemini, test yaz.'), ['gemini']);
  assert.deepEqual(extractMentions('(@GPT) ne dersin?'), ['gpt']);
  assert.deepEqual(extractMentions('düz metin'), []);
});

test('transcript renders the agent as assistant and everyone else as labelled user turns', () => {
  const history = [
    message({ id: '1', senderId: 'system', senderType: 'system', content: 'Room initialized.' }),
    message({ id: '2', senderId: 'human', content: '@Sonnet auth akışını yaz' }),
    message({ id: '3', senderId: 'a1', senderType: 'agent', content: 'Önce JWT stratejisi' }),
    message({ id: '4', senderId: 'a2', senderType: 'agent', content: 'Refresh token ekliyorum' }),
  ];

  const turns = buildTranscript(sonnet, history, names);

  assert.equal(turns.length, 2, 'three non-self lines merge into one user turn');
  assert.equal(turns[0].role, 'user');
  assert.match(turns[0].content, /^\[System\]/);
  assert.match(turns[0].content, /Operator \(Human\):/);
  assert.match(turns[0].content, /Claude Opus \(Software Architect\):/);
  // The agent's own line is unlabelled: it is speaking, not being quoted.
  assert.equal(turns[1].role, 'assistant');
  assert.equal(turns[1].content, 'Refresh token ekliyorum');
});

test('a leading assistant turn is relabelled, not discarded', () => {
  const history = [
    message({ id: '1', senderId: 'a2', senderType: 'agent', content: 'my earlier point' }),
    message({ id: '2', senderId: 'human', content: 'and now?' }),
  ];
  const turns = buildTranscript(sonnet, history, names);

  assert.equal(turns[0].role, 'user', 'providers reject a conversation starting with assistant');
  // Dropping it threw the content away: with same-role runs merged
  // first, an agent that spoke the last several messages lost all of
  // them and would repeat or contradict itself.
  assert.match(turns[0].content, /my earlier point/);
  assert.match(turns[0].content, /and now\?/);
});

test('a window containing only the agent\'s own messages still yields a transcript', () => {
  const history = [
    message({ id: '1', senderId: 'a2', senderType: 'agent', content: 'first' }),
    message({ id: '2', senderId: 'a2', senderType: 'agent', content: 'second' }),
  ];
  const turns = buildTranscript(sonnet, history, names);

  // This used to produce [] and fail the turn with a 422 — reachable
  // with a small context window or an agent being worked repeatedly.
  assert.ok(turns.length > 0);
  assert.equal(turns[0].role, 'user');
  assert.match(turns[0].content, /first/);
  assert.match(turns[0].content, /second/);
});

test('mentions survive the markup models actually write', () => {
  // The earlier lookbehind allowed only whitespace and a little
  // punctuation, so none of these registered — and model-authored text,
  // which is where most mentions come from, is full of them.
  assert.deepEqual(extractMentions('**@Sonnet** take a look'), ['sonnet']);
  assert.deepEqual(extractMentions('"@Sonnet", please'), ['sonnet']);
  assert.deepEqual(extractMentions('- @Sonnet\n- @Gemini'), ['sonnet', 'gemini']);
  assert.deepEqual(extractMentions('>@Sonnet'), ['sonnet']);
  assert.deepEqual(extractMentions('[@Sonnet]'), ['sonnet']);
  // Still not an address.
  assert.deepEqual(extractMentions('reach ops@acme.com'), []);
  assert.deepEqual(extractMentions('a.b@c.com'), []);
});

test('an unknown speaker keeps an identity instead of becoming "Participant"', () => {
  const history = [
    message({ id: '1', senderId: 'removed-agent-7', senderType: 'agent', content: 'from before' }),
    message({ id: '2', senderId: 'other-ghost-9', senderType: 'agent', content: 'also from before' }),
  ];
  const turns = buildTranscript(sonnet, history, names);

  // Two unknown speakers both rendered as "Participant", so an agent
  // could not tell them apart at all.
  assert.match(turns[0].content, /removed-agent-7/);
  assert.match(turns[0].content, /other-ghost-9/);
});

test('the same history yields different roles per agent perspective', () => {
  const history = [
    message({ id: '1', senderId: 'human', content: 'soru' }),
    message({ id: '2', senderId: 'a1', senderType: 'agent', content: 'Opus cevabı' }),
    message({ id: '3', senderId: 'a2', senderType: 'agent', content: 'Sonnet cevabı' }),
  ];

  assert.deepEqual(buildTranscript(opus, history, names).map((t) => t.role), ['user', 'assistant', 'user']);
  assert.deepEqual(buildTranscript(sonnet, history, names).map((t) => t.role), ['user', 'assistant']);
});
