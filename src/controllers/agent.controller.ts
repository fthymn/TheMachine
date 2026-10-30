import { NextFunction, Request, Response } from 'express';
import { agentService } from '../services/agent.service';
import { sendSuccess } from '../utils/api-response';

export class AgentController {
  /** POST /api/agents */
  async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      sendSuccess(res, await agentService.create(req.body), 201);
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/agents */
  async getAll(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      sendSuccess(res, await agentService.getAll());
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/agents/:id */
  async getById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      sendSuccess(res, await agentService.getById(req.params.id));
    } catch (err) {
      next(err);
    }
  }
}

export const agentController = new AgentController();
