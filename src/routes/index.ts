import { Request, Response, Router } from 'express';
import projectRoutes from './project.routes';
import agentRoutes from './agent.routes';
import { sendSuccess } from '../utils/api-response';

const api = Router();

/** GET /api/health — liveness probe for mobile & infra. */
api.get('/health', (_req: Request, res: Response) => {
  sendSuccess(res, { status: 'ok', service: 'the-machine', version: '0.1.0' });
});

api.use('/projects', projectRoutes);
api.use('/agents', agentRoutes);

export default api;
