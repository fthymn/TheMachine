import { NextFunction, Request, Response } from 'express';
import { agentService } from '../services/agent.service';
import { sendSuccess } from '../utils/api-response';

export class AgentController {
  /** POST /api/agents */
  create(req: Request, res: Response, next: NextFunction): void {
    try {
      sendSuccess(res, agentService.create(req.body), 201);
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/agents */
  getAll(_req: Request, res: Response, next: NextFunction): void {
    try {
      sendSuccess(res, agentService.getAll());
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/agents/:id */
  getById(req: Request, res: Response, next: NextFunction): void {
    try {
      sendSuccess(res, agentService.getById(req.params.id));
    } catch (err) {
      next(err);
    }
  }
}

export const agentController = new AgentController();
