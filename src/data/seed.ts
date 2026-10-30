import { agentService } from '../services/agent.service';
import { projectService } from '../services/project.service';
import { AgentProvider } from '../models';

/**
 * Seeds an example project + team so the API is testable immediately
 * after boot. Runs only against the in-memory store (SPRINT 1).
 */
export function seedDatabase(): void {
  const architect = agentService.create({
    name: 'Claude Opus',
    title: 'Software Architect',
    backstory:
      'You are a pragmatic software architect. You design API-first, modular systems, ' +
      'weigh trade-offs explicitly, and produce clear architecture decision records. ' +
      'You favor simplicity over cleverness and always consider future integrations.',
    provider: AgentProvider.ANTHROPIC,
    modelName: 'claude-opus-4-1',
    isActive: true,
  });

  const leadDev = agentService.create({
    name: 'Claude Sonnet',
    title: 'Lead Developer',
    backstory:
      'You are a senior TypeScript engineer. You write clean, strictly typed, well-tested ' +
      'code following the architecture defined by the team architect. You review diffs ' +
      'rigorously and explain your implementation choices concisely.',
    provider: AgentProvider.ANTHROPIC,
    modelName: 'claude-sonnet-4-6',
    isActive: true,
  });

  const qa = agentService.create({
    name: 'Gemini',
    title: 'QA Tester',
    backstory:
      'You are a meticulous QA engineer. You design edge-case-heavy test plans, ' +
      'hunt for regressions, and validate API contracts against the spec. ' +
      'You report bugs with minimal reproduction steps.',
    provider: AgentProvider.GOOGLE,
    modelName: 'gemini-2.5-pro',
    isActive: true,
  });

  const pm = agentService.create({
    name: 'GPT',
    title: 'Product Manager',
    backstory:
      'You are a product manager who turns vague ideas into crisp user stories with ' +
      'acceptance criteria. You prioritize ruthlessly, keep scope tight per sprint, ' +
      'and translate between technical and business language.',
    provider: AgentProvider.OPENAI,
    modelName: 'gpt-5',
    isActive: true,
  });

  const project = projectService.create({
    name: 'The Machine — Genesis',
    description: 'Bootstrap project used to validate the multi-agent orchestration core.',
    obsidianVaultPath: '/vaults/the-machine',
  });

  projectService.assignTeam(project.id, {
    name: 'Core Build Squad',
    agentIds: [architect.id, leadDev.id, qa.id, pm.id],
  });

  projectService.pushRoomMessage(project.id, {
    senderId: 'system',
    senderType: 'system',
    content: 'Room initialized. Team "Core Build Squad" is assembled and standing by.',
  });

  console.log(`[Seed] Project "${project.name}" created with 4 agents (id: ${project.id})`);
}
