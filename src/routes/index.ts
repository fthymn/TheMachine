import { Request, Response, Router } from 'express';
import projectRoutes from './project.routes';
import agentRoutes from './agent.routes';
import { roomController } from '../controllers/room.controller';
import { audioController } from '../controllers/audio.controller';
import { sendSuccess } from '../utils/api-response';

const api = Router();

/** GET /api/health — liveness probe for mobile & infra. */
api.get('/health', (_req: Request, res: Response) => {
  sendSuccess(res, { status: 'ok', service: 'the-machine', version: '0.1.0' });
});

api.use('/projects', projectRoutes);
api.use('/agents', agentRoutes);
api.get('/runtimes', roomController.runtimeStatus.bind(roomController));
api.get('/tools', roomController.toolStatus.bind(roomController));
api.get('/audio/status', audioController.status.bind(audioController));

export default api;
