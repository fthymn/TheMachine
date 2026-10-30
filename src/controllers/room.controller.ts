import { NextFunction, Request, Response } from 'express';
import { orchestratorService } from '../services/orchestrator.service';
import { projectService } from '../services/project.service';
import { runtimeRegistry } from '../runtime/runtime.registry';
import { sendSuccess } from '../utils/api-response';

export class RoomController {
  /** GET /api/projects/:id/room */
  getRoom(req: Request, res: Response, next: NextFunction): void {
    try {
      projectService.getById(req.params.id); // 404s on unknown project
      sendSuccess(res, projectService.getRoom(req.params.id));
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/projects/:id/room/messages
   * Body: { content, senderId?, senderType?, strategy? }
   * Posts a message and returns the agent turns it produced.
   */
  async dispatch(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await orchestratorService.dispatch(req.params.id, req.body);
      sendSuccess(res, result, 201);
    } catch (err) {
      next(err);
    }
  }

  /** PATCH /api/projects/:id/room/audio — Body: { isAudioActive: boolean } */
  setAudio(req: Request, res: Response, next: NextFunction): void {
    try {
      const room = projectService.setAudioActive(
        req.params.id,
        Boolean(req.body?.isAudioActive),
      );
      sendSuccess(res, room);
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/runtimes — which providers are configured and usable. */
  runtimeStatus(_req: Request, res: Response, next: NextFunction): void {
    try {
      sendSuccess(res, runtimeRegistry.status());
    } catch (err) {
      next(err);
    }
  }
}

export const roomController = new RoomController();
