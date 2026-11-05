import { NextFunction, Request, Response } from 'express';
import { livekitService } from '../livekit/livekit.service';
import { ParticipantRole } from '../livekit/livekit.types';
import { sendSuccess } from '../utils/api-response';
import { ValidationError } from '../utils/app-error';

const ROLES: ParticipantRole[] = ['operator', 'agent', 'observer'];

export class AudioController {
  /**
   * POST /api/projects/:id/audio/token
   * Body: { role?: 'operator' | 'agent' | 'observer', agentId?: string }
   *
   * Mints a join credential. The room name is derived server-side from
   * the project id, so a client cannot ask for a room it should not be in.
   */
  async issueToken(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const role = (req.body?.role ?? 'operator') as ParticipantRole;
      if (!ROLES.includes(role)) {
        throw new ValidationError(`"role" must be one of: ${ROLES.join(', ')}`);
      }

      sendSuccess(
        res,
        await livekitService.issueToken({
          projectId: req.params.id,
          role,
          ...(req.body?.agentId ? { agentId: String(req.body.agentId) } : {}),
        }),
        201,
      );
    } catch (err) {
      next(err);
    }
  }

  /** POST /api/projects/:id/audio/start — marks the room live and returns the operator's token. */
  async start(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      sendSuccess(res, await livekitService.startSession(req.params.id), 201);
    } catch (err) {
      next(err);
    }
  }

  /** POST /api/projects/:id/audio/stop */
  async stop(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await livekitService.endSession(req.params.id);
      sendSuccess(res, { projectId: req.params.id, isAudioActive: false });
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/audio/status — whether audio can be used at all on this deployment. */
  status(_req: Request, res: Response, next: NextFunction): void {
    try {
      sendSuccess(res, {
        provider: 'livekit',
        configured: livekitService.isConfigured(),
      });
    } catch (err) {
      next(err);
    }
  }
}

export const audioController = new AudioController();
