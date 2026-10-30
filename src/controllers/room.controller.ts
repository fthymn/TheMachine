import { NextFunction, Request, Response } from 'express';
import { orchestratorService } from '../services/orchestrator.service';
import { projectService } from '../services/project.service';
import { runtimeRegistry } from '../runtime/runtime.registry';
import { toolRegistry } from '../tools/tool.registry';
import { mcpManager } from '../mcp/mcp.manager';
import { sendSuccess } from '../utils/api-response';

export class RoomController {
  /** GET /api/projects/:id/room */
  async getRoom(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await projectService.getById(req.params.id); // 404s on unknown project
      sendSuccess(res, await projectService.getRoom(req.params.id));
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
      sendSuccess(res, await orchestratorService.dispatch(req.params.id, req.body), 201);
    } catch (err) {
      next(err);
    }
  }

  /** PATCH /api/projects/:id/room/audio — Body: { isAudioActive: boolean } */
  async setAudio(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await projectService.getById(req.params.id);
      const meta = await projectService.setAudioActive(
        req.params.id,
        Boolean(req.body?.isAudioActive),
      );
      sendSuccess(res, meta);
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/tools — what agents can currently reach, and which MCP servers backed it. */
  toolStatus(_req: Request, res: Response, next: NextFunction): void {
    try {
      sendSuccess(res, {
        tools: toolRegistry.definitions().map((t) => ({ name: t.name, description: t.description })),
        mcpServers: mcpManager.status(),
      });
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
