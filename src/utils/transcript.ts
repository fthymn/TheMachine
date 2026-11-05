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

/**
 * Renders one room message as a speaker-labelled line.
 *
 * An unknown sender falls back to its id rather than to "Participant":
 * the map holds the active roster plus the human, so a deactivated agent
 * or one removed from the team used to appear as "Participant" — and
 * with two such speakers an agent could not tell them apart at all.
 */
function label(message: RoomMessage, speakerNames: Map<string, string>): string {
  if (message.senderType === 'system') return `[System] ${message.content}`;
  const name = speakerNames.get(message.senderId) ?? `Participant ${message.senderId}`;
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
  //
  // Dropping the agent's own leading turns threw its content away: with
  // same-role runs merged first, an agent that spoke the last several
  // messages lost all of them and would repeat or contradict itself —
  // and a window containing only its own messages produced an empty
  // transcript, failing the turn with a 422. So the opening is
  // re-labelled as context instead of deleted.
  if (turns.length > 0 && turns[0].role === 'assistant') {
    const own = turns.shift()!;
    turns.unshift({
      role: 'user',
      content: `[System] Earlier in this room you said:\n${own.content}`,
    });
    // The re-labelled turn may now sit next to a following user turn.
    if (turns.length > 1 && turns[1].role === 'user') {
      turns[0].content = `${turns[0].content}\n\n${turns[1].content}`;
      turns.splice(1, 1);
    }
  }

  return turns;
}

/**
 * Extracts @Mentions so a message can be directed at specific agents.
 *
 * The lookbehind excludes an address-like character before the @, which
 * keeps "ops@acme.com" from registering. It is a negative class rather
 * than a list of allowed separators: the earlier version allowed only
 * whitespace and a few punctuation marks, so `**@Sonnet**`, `"@Sonnet"`
 * and `- @Sonnet` were not mentions — and model-authored text, which is
 * where most mentions come from, is full of exactly that markup.
 */
export function extractMentions(content: string): string[] {
  const matches = content.matchAll(/(?<![\p{L}\p{N}._%+-])@([\p{L}\p{N}_-]+)/gu);
  return [...matches].map((match) => match[1].toLowerCase());
}
