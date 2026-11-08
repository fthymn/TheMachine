import { agentService } from '../services/agent.service';
import { projectService } from '../services/project.service';
import { AgentProvider } from '../models';
import { env } from '../config/env';
import { hasExistingData } from '../repositories';

/**
 * Seeds an example project + team so the API is testable immediately
 * after boot.
 *
 * Runs against every driver, which is why the guard below exists: with a
 * durable one, re-seeding would duplicate the roster on each restart.
 */
export async function seedDatabase(): Promise<void> {
  // With a durable driver, re-seeding on every boot would duplicate the
  // roster and pollute an in-progress session.
  if (await hasExistingData()) {
    console.log('[Seed] Existing data restored — skipping seed');
    return;
  }

  const architect = await agentService.create({
    name: 'Claude Opus',
    title: 'Software Architect',
    backstory:
      'You are a pragmatic software architect. You design API-first, modular systems, ' +
      'weigh trade-offs explicitly, and produce clear architecture decision records. ' +
      'You favor simplicity over cleverness and always consider future integrations.',
    provider: AgentProvider.ANTHROPIC,
    modelName: env.seedModels.architect,
    isActive: true,
  });

  const leadDev = await agentService.create({
    name: 'Claude Sonnet',
    title: 'Lead Developer',
    backstory:
      'You are a senior TypeScript engineer. You write clean, strictly typed, well-tested ' +
      'code following the architecture defined by the team architect. You review diffs ' +
      'rigorously and explain your implementation choices concisely.',
    provider: AgentProvider.ANTHROPIC,
    modelName: env.seedModels.leadDeveloper,
    isActive: true,
  });

  const qa = await agentService.create({
    name: 'Gemini',
    title: 'QA Tester',
    backstory:
      'You are a meticulous QA engineer. You design edge-case-heavy test plans, ' +
      'hunt for regressions, and validate API contracts against the spec. ' +
      'You report bugs with minimal reproduction steps.',
    provider: AgentProvider.GOOGLE,
    modelName: env.seedModels.qa,
    isActive: true,
  });

  const pm = await agentService.create({
    name: 'GPT',
    title: 'Product Manager',
    backstory:
      'You are a product manager who turns vague ideas into crisp user stories with ' +
      'acceptance criteria. You prioritize ruthlessly, keep scope tight per sprint, ' +
      'and translate between technical and business language.',
    provider: AgentProvider.OPENAI,
    modelName: env.seedModels.productManager,
    isActive: true,
  });

  /**
   * A vault path only when vaults are configured.
   *
   * Vault roots are confined to VAULT_BASE_DIR, so seeding one
   * unconditionally made a fresh install with no vault configured fail
   * to boot at all — found by the boot test, which is why it exists. The
   * room works without a vault; the agents simply have no notes to read.
   */
  const project = await projectService.create({
    name: 'The Machine — Genesis',
    description: 'Bootstrap project used to validate the multi-agent orchestration core.',
    ...(env.vault.baseDir ? { obsidianVaultPath: '.' } : {}),
  });

  if (!env.vault.baseDir) {
    console.log(
      '[Seed] VAULT_BASE_DIR is not set, so the project has no vault. ' +
        'Set it and give the project an obsidianVaultPath to let agents read and write notes.',
    );
  }

  await projectService.assignTeam(project.id, {
    name: 'Core Build Squad',
    agentIds: [architect.id, leadDev.id, qa.id, pm.id],
  });

  await projectService.pushRoomMessage(project.id, {
    senderId: 'system',
    senderType: 'system',
    content: 'Room initialized. Team "Core Build Squad" is assembled and standing by.',
  });

  console.log(`[Seed] Project "${project.name}" created with 4 agents (id: ${project.id})`);
  console.log(
    '[Seed] Model names come from SEED_MODEL_* and drift with the providers. ' +
      'If an agent fails every turn with a 404, check its modelName first.',
  );
}
