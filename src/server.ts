import dotenv from 'dotenv';
dotenv.config();

import { createApp } from './app';
import { seedDatabase } from './data/seed';

const PORT = Number(process.env.PORT) || 3000;

function bootstrap(): void {
  seedDatabase();

  const app = createApp();
  app.listen(PORT, () => {
    console.log('──────────────────────────────────────────────');
    console.log('  THE MACHINE — Multi-Agent Orchestration API');
    console.log(`  Listening on http://localhost:${PORT}`);
    console.log(`  Health check:  GET /api/health`);
    console.log('──────────────────────────────────────────────');
  });
}

bootstrap();
