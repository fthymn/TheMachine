import { NextFunction, Request, Response } from 'express';
import { projectService } from '../services/project.service';
import { sendSuccess } from '../utils/api-response';

/**
 * ProjectController — translates HTTP <-> domain.
 * No business logic here; errors bubble to the global error middleware.
 */
export class ProjectController {
  /** POST /api/projects */
  async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      sendSuccess(res, await projectService.create(req.body), 201);
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/projects */
  async getAll(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      sendSuccess(res, await projectService.getAll());
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/projects/:id */
  async getById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      sendSuccess(res, await projectService.getById(req.params.id));
    } catch (err) {
      next(err);
    }
  }

  /** POST /api/projects/:id/team */
  async assignTeam(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      sendSuccess(res, await projectService.assignTeam(req.params.id, req.body), 201);
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/projects/:id/workspace */
  async getWorkspace(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      sendSuccess(res, await projectService.getWorkspace(req.params.id));
    } catch (err) {
      next(err);
    }
  }
}

export const projectController = new ProjectController();
