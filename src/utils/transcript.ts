import { Agent, RoomMessage } from '../models';
import { RuntimeMessage } from '../runtime/runtime.types';

/**
 * transcript.ts
 * ------------------------------------------------------------------
 * A shared room is a group chat; a provider API is a two-party chat.
 * This module bridges the two.
 *
 * From the point of view of agent X: X's own lines become 'assistant'
 * turns, and every other participant — humans, system notices and the
 * other agents — collapses into 'user' turns, speaker-labelled so X can
 * still tell who said what.
 */

/** Renders one room message as a speaker-labelled line. */
function label(message: RoomMessage, speakerNames: Map<string, string>): string {
  if (message.senderType === 'system') return `[System] ${message.content}`;
  const name = speakerNames.get(message.senderId) ?? 'Participant';
  return `${name}: ${message.content}`;
}

/**
 * Builds the runtime context for `agent` out of recent room history.
 *
 * Consecutive non-agent lines are merged into a single 'user' turn
 * because most providers reject two same-role messages in a row.
 */
export function buildTranscript(
  agent: Agent,
  history: RoomMessage[],
  speakerNames: Map<string, string>,
): RuntimeMessage[] {
  const turns: RuntimeMessage[] = [];

  for (const message of history) {
    const isSelf = message.senderId === agent.id;
    const role: RuntimeMessage['role'] = isSelf ? 'assistant' : 'user';
    const text = isSelf ? message.content : label(message, speakerNames);

    const previous = turns[turns.length - 1];
    if (previous && previous.role === role) {
      previous.content = `${previous.content}\n\n${text}`;
    } else {
      turns.push({ role, content: text });
    }
  }

  // Providers expect the conversation to open with a user turn.
  while (turns.length > 0 && turns[0].role === 'assistant') {
    turns.shift();
  }

  return turns;
}

/**
 * Extracts @Mentions so a message can be directed at specific agents.
 * The leading lookbehind keeps e-mail addresses ("ops@acme.com") from
 * registering as mentions.
 */
export function extractMentions(content: string): string[] {
  const matches = content.match(/(?<=^|[\s(,.;:!?])@([\p{L}\p{N}_-]+)/gu) ?? [];
  return matches.map((m) => m.slice(m.indexOf('@') + 1).toLowerCase());
}
