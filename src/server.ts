import dotenv from 'dotenv';
dotenv.config();

import { createApp } from './app';
import { seedDatabase } from './data/seed';
import { initPersistence, shutdownPersistence } from './repositories';
import { bootstrapTools } from './tools/bootstrap-tools';
import { assertAuthConfigured } from './middleware/auth';
import { mcpManager } from './mcp/mcp.manager';
import { env } from './config/env';
import { releaseAllFloors } from './services/project.service';

async function bootstrap(): Promise<void> {
  // Before anything binds a port, so a misconfigured deployment fails at
  // startup rather than serving an open API.
  assertAuthConfigured();

  // Persistence next: services resolve repositories lazily, but the
  // seeder runs immediately, so the container has to exist first.
  await initPersistence();
  // Before anything can take a floor, and before the listener accepts a
  // request: a floor held by a dispatch that died with the process is
  // cleared here, which is the only moment at which no in-flight
  // dispatch can exist. See releaseAllFloors.
  await releaseAllFloors();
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

  /**
   * Graceful shutdown.
   *
   * Four things that were missing: re-entrancy protection (a second
   * SIGINT used to start a second shutdown), an exit deadline (an open
   * SSE stream means server.close() never resolves on its own), awaiting
   * the close at all, and clearing any room left mid-turn — a dispatch
   * cut by exit left activeSpeakerId pinned to the agent that was
   * speaking, and nothing on the next boot ever cleared it, so the room
   * reported someone holding the mic forever.
   */
  let shuttingDown = false;
  const shutdown = (signal: string) => async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[Shutdown] ${signal} received — draining…`);

    // Hard deadline: an unresponsive provider or a wedged MCP child must
    // not keep the process alive indefinitely.
    const deadline = setTimeout(() => {
      console.warn('[Shutdown] deadline reached — exiting with work in flight');
      process.exit(1);
    }, env.shutdownGraceMs);
    deadline.unref();

    try {
      // Existing SSE connections are closed explicitly; otherwise this
      // waits for clients that have no reason to leave.
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await mcpManager.disconnectAll();
      // A courtesy, not the guarantee — the boot call above is. This one
      // only ever runs for the shutdowns that reach this handler, which
      // are not the ones that leave a floor held.
      await releaseAllFloors();
      await shutdownPersistence();
      console.log('[Shutdown] clean');
      process.exit(0);
    } catch (err) {
      console.error('[Shutdown] failed:', err);
      process.exit(1);
    }
  };
  process.on('SIGINT', shutdown('SIGINT'));
  process.on('SIGTERM', shutdown('SIGTERM'));

  /**
   * Last-resort handlers.
   *
   * Without these, one unhandled rejection anywhere — a detached
   * background summarization, an EPIPE from a dead MCP child — takes
   * down every room, every SSE subscriber and every in-flight dispatch.
   * They log and keep serving rather than exiting on a fault that may
   * affect one request.
   */
  process.on('unhandledRejection', (reason: unknown) => {
    console.error(
      JSON.stringify({
        at: new Date().toISOString(),
        level: 'error',
        event: 'unhandledRejection',
        error: reason instanceof Error ? reason.message : String(reason),
        stack: reason instanceof Error ? reason.stack : undefined,
      }),
    );
  });
  process.on('uncaughtException', (err: Error) => {
    console.error(
      JSON.stringify({
        at: new Date().toISOString(),
        level: 'error',
        event: 'uncaughtException',
        error: err.message,
        stack: err.stack,
      }),
    );
  });
}

bootstrap().catch((err) => {
  console.error('[Bootstrap] Failed to start:', err);
  process.exit(1);
});
