import { NextFunction, Request, Response } from 'express';
import { projectService } from '../services/project.service';
import { sendSuccess } from '../utils/api-response';

/**
 * ProjectController — translates HTTP <-> domain.
 * No business logic here; errors bubble to the global error middleware.
 */
export class ProjectController {
  /** POST /api/projects */
  create(req: Request, res: Response, next: NextFunction): void {
    try {
      const project = projectService.create(req.body);
      sendSuccess(res, project, 201);
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/projects */
  getAll(_req: Request, res: Response, next: NextFunction): void {
    try {
      sendSuccess(res, projectService.getAll());
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/projects/:id */
  getById(req: Request, res: Response, next: NextFunction): void {
    try {
      sendSuccess(res, projectService.getById(req.params.id));
    } catch (err) {
      next(err);
    }
  }

  /** POST /api/projects/:id/team */
  assignTeam(req: Request, res: Response, next: NextFunction): void {
    try {
      const team = projectService.assignTeam(req.params.id, req.body);
      sendSuccess(res, team, 201);
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/projects/:id/workspace */
  getWorkspace(req: Request, res: Response, next: NextFunction): void {
    try {
      sendSuccess(res, projectService.getWorkspace(req.params.id));
    } catch (err) {
      next(err);
    }
  }
}

export const projectController = new ProjectController();
