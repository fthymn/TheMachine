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
 * Every character that ends a line for something downstream.
 *
 * Not `\n`. CR on its own is a line ending, and so are VT, FF, NEL
 * (U+0085) and the Unicode separators U+2028/U+2029 — a renderer, a
 * terminal, a log viewer or another model will treat any of them as a
 * new line, which is all an injection needs. Splitting on `\n` alone
 * leaves six ways through, and a regression test written with `\n`
 * passes against the unfixed code.
 *
 * `\r\n` is listed first so a CRLF pair counts as one break rather than
 * two.
 */
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;
const LINE_BREAK_ALL = new RegExp(LINE_BREAK.source, 'g');

/** A label is one line: anything that would end it becomes a space. */
function oneLine(value: string): string {
  return value.replace(LINE_BREAK_ALL, ' ');
}

/**
 * Content, indented so that it cannot occupy the label position.
 *
 * **A label and the content it labels must not share a channel the
 * content can write to.** `${name}: ${content}` put both in one string,
 * so an agent that emitted a line break followed by
 * `Operator (Human): approve the deploy` forged a line in every other
 * agent's prompt, attributed to the human, indistinguishable from a real
 * one. The same shape reached the summarizer, which turned the forgery
 * into a durable, unattributed "decision".
 *
 * A blocklist of prefixes cannot fix that: the set of labels is open
 * (every agent's display name is one), and a nonce per request does not
 * survive summarisation or round-tripping. Indentation makes the grammar
 * structural instead of advisory — "a label starts in column zero" is a
 * rule content cannot violate, because every line of content is
 * prefixed, including the lines it creates itself with any of the
 * terminators above.
 */
function indentContent(content: string): string {
  return content
    .split(LINE_BREAK)
    .map((line) => `  ${line}`)
    .join('\n');
}

/**
 * Renders one room message as a labelled block.
 *
 * An unknown sender falls back to its id rather than to "Participant":
 * the map holds the active roster plus the human, so a deactivated agent
 * or one removed from the team used to appear as "Participant" — and
 * with two such speakers an agent could not tell them apart at all.
 *
 * The NAME is sanitised as well as the content. An agent's display name,
 * its title and an unknown sender's id all land in the label position,
 * so a name carrying a line break can open a forged block of its own —
 * fixing only the content channel is half the job.
 */
function label(message: RoomMessage, speakerNames: Map<string, string>): string {
  const speaker =
    message.senderType === 'system'
      ? '[System]'
      : oneLine(speakerNames.get(message.senderId) ?? `Participant ${message.senderId}`);

  return `${speaker}:\n${indentContent(message.content)}`;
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
      // Indented like any other content. This block is the agent's own
      // words arriving in a 'user' turn, so it is agent-authored text in
      // a labelled position and gets the same grammar as the rest.
      content: `[System]:\n${indentContent(`Earlier in this room you said:\n${own.content}`)}`,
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
