import { ITool, ToolExecution } from '../tools/tool.types';
import { memoryService } from './memory.service';

/**
 * Memory as a tool, not only as an automatic background process.
 *
 * Automatic summarization captures what a conversation was about; it
 * cannot know which single sentence the team will need in six weeks.
 * Letting an agent record a decision explicitly — and search memory
 * before re-litigating one — is the difference between a log and a
 * working memory.
 */
export function createMemoryTools(): ITool[] {
  const remember: ITool = {
    definition: {
      name: 'memory_record',
      description:
        'Record a decision or constraint in long-term memory so future sessions recall it. ' +
        'Use for things that outlive this conversation: architectural choices, agreed ' +
        'constraints, rejected options and why.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The decision or constraint, stated in full on its own' },
          kind: { type: 'string', enum: ['decision', 'note'], description: 'decision for choices, note otherwise' },
        },
        required: ['text'],
      },
    },
    async execute(args, ctx): Promise<ToolExecution> {
      if (!memoryService.enabled) {
        return { content: 'Long-term memory is disabled on this deployment.', isError: true };
      }
      const text = String(args.text ?? '').trim();
      if (!text) return { content: 'Nothing to record: "text" was empty.', isError: true };

      // Attribution matters: "we decided X" is worth less without who.
      await memoryService.store(ctx.projectId, text, args.kind === 'decision' ? 'decision' : 'note', {
        recordedBy: ctx.agentName,
        agentId: ctx.agentId,
      });
      return { content: 'Recorded in long-term memory.', isError: false };
    },
  };

  const recall: ITool = {
    definition: {
      name: 'memory_search',
      description:
        'Search long-term memory from earlier sessions. Use this before proposing a ' +
        'direction, to check whether the team already decided it.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'What to look for' } },
        required: ['query'],
      },
    },
    async execute(args, ctx): Promise<ToolExecution> {
      if (!memoryService.enabled) {
        return { content: 'Long-term memory is disabled on this deployment.', isError: true };
      }
      const hits = await memoryService.recall(ctx.projectId, String(args.query ?? ''));
      if (hits.length === 0) return { content: 'No relevant memory found.', isError: false };

      return {
        content: hits
          .map(
            (h) =>
              `[${h.record.kind} · ${h.record.createdAt.slice(0, 10)} · score ${h.score.toFixed(2)}] ${h.record.text}`,
          )
          .join('\n'),
        isError: false,
      };
    },
  };

  return [remember, recall];
}
