import dotenv from 'dotenv';
dotenv.config();

import { createApp } from './app';
import { seedDatabase } from './data/seed';
import { initPersistence, shutdownPersistence } from './repositories';
import { bootstrapTools } from './tools/bootstrap-tools';
import { assertAuthConfigured } from './middleware/auth';
import { mcpManager } from './mcp/mcp.manager';
import { env } from './config/env';

async function bootstrap(): Promise<void> {
  // Persistence first: services resolve repositories lazily but the
  // seeder runs immediately, so the container must already exist.
  // Checked before anything binds a port, so a misconfigured production
  // deployment fails at startup rather than serving an open API.
  assertAuthConfigured();

  await initPersistence();
  await seedDatabase();
  await bootstrapTools();

  const app = createApp();
  const server = app.listen(env.port, () => {
    console.log('──────────────────────────────────────────────');
    console.log('  THE MACHINE — Multi-Agent Orchestration API');
    console.log(`  Listening on http://localhost:${env.port}`);
    console.log(`  Health check:  GET /api/health`);
    console.log('──────────────────────────────────────────────');
  });

  // Flush pending snapshot writes before the process exits, otherwise a
  // debounced write from the last few hundred milliseconds is lost.
  const shutdown = (signal: string) => async (): Promise<void> => {
    console.log(`\n[Shutdown] ${signal} received — flushing state…`);
    server.close();
    await mcpManager.disconnectAll();
    await shutdownPersistence();
    process.exit(0);
  };
  process.on('SIGINT', shutdown('SIGINT'));
  process.on('SIGTERM', shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  console.error('[Bootstrap] Failed to start:', err);
  process.exit(1);
});
