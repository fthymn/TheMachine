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

test('a leading assistant turn is dropped so the conversation opens with user', () => {
  const history = [
    message({ id: '1', senderId: 'a2', senderType: 'agent', content: 'eski replik' }),
    message({ id: '2', senderId: 'human', content: 'soru' }),
  ];
  const turns = buildTranscript(sonnet, history, names);
  assert.equal(turns[0].role, 'user', 'providers reject a conversation starting with assistant');
  assert.equal(turns.length, 1);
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
