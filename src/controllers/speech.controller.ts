import { NextFunction, Request, Response } from 'express';
import { env } from '../config/env';
import { speechService } from '../speech/speech.service';
import { speechRegistry } from '../speech/speech.registry';
import { sttService } from '../speech/stt.service';
import { projectService } from '../services/project.service';
import { orchestratorService, RoutingStrategy } from '../services/orchestrator.service';
import { AudioFormat } from '../speech/speech.types';
import { sendSuccess } from '../utils/api-response';
import { ValidationError } from '../utils/app-error';

const FORMATS: AudioFormat[] = ['mp3', 'wav', 'opus'];
const MIME: Record<AudioFormat, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  opus: 'audio/ogg',
};

export class SpeechController {
  /**
   * GET /api/speech/:clip
   * `:clip` is `<hash>.<format>` as handed out in a turn's speech url.
   *
   * Serves raw audio rather than the JSON envelope: an audio element
   * needs bytes, and base64 in JSON would inflate every clip by a third
   * for no benefit.
   */
  async get(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const [id, extension] = splitClip(req.params.clip);
      const audio = await speechService.read(id, extension);

      res.writeHead(200, {
        'Content-Type': MIME[extension],
        'Content-Length': audio.byteLength,
        // Clips are content-addressed, so a given URL is immutable.
        'Cache-Control': 'public, max-age=31536000, immutable',
      });
      res.end(audio);
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/speech
   * Body: { text, voice? }
   * Synthesizes arbitrary text — used by a client to voice the
   * operator's own lines, or to preview a voice.
   */
  async synthesize(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const text = String(req.body?.text ?? '');
      if (!text.trim()) throw new ValidationError('"text" is required');

      const voice =
        typeof req.body?.voice === 'string' && req.body.voice
          ? req.body.voice
          : speechRegistry.get(env.speech.provider).defaultVoices()[0];

      sendSuccess(res, await speechService.synthesize(text, voice), 201);
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/projects/:id/room/voice
   * Body: raw audio bytes, with Content-Type set to the recording's type.
   * Query: ?strategy=&language=&transcribeOnly=
   *
   * Transcribes the operator's recording and, by default, dispatches it
   * into the room as their message — one request for "talk to the team"
   * rather than transcribe-then-post, which would leave a client holding
   * a transcript it has to decide what to do with.
   */
  async voice(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const projectId = req.params.id;
      await projectService.getById(projectId); // 404s before touching a provider

      const audio = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const contentType = req.headers['content-type'] ?? '';
      const language = typeof req.query.language === 'string' ? req.query.language : undefined;

      // The roster doubles as recognition vocabulary; see SpeechToTextService.
      const workspace = await projectService.getWorkspace(projectId);
      const transcription = await sttService.transcribe(
        audio,
        String(contentType),
        workspace.activeAgents,
        language,
      );

      // Transcribe-only exists so a client can show the person what was
      // heard and let them correct it before the agents act on it.
      if (req.query.transcribeOnly === 'true') {
        sendSuccess(res, { transcription, dispatched: null }, 201);
        return;
      }

      const dispatched = await orchestratorService.dispatch(projectId, {
        content: transcription.text,
        ...(isStrategy(req.query.strategy) ? { strategy: req.query.strategy } : {}),
      });

      sendSuccess(res, { transcription, dispatched }, 201);
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/speech/status — which voice providers are usable, both directions. */
  status(_req: Request, res: Response, next: NextFunction): void {
    try {
      sendSuccess(res, {
        enabled: speechService.enabled,
        configured: speechService.isConfigured(),
        providers: speechRegistry.status(),
        transcription: {
          enabled: sttService.enabled,
          configured: sttService.isConfigured(),
          providers: sttService.status(),
        },
      });
    } catch (err) {
      next(err);
    }
  }
}

export const speechController = new SpeechController();

function isStrategy(value: unknown): value is RoutingStrategy {
  return value === 'directed' || value === 'round_robin' || value === 'broadcast';
}

function splitClip(clip: string): [string, AudioFormat] {
  const index = clip.lastIndexOf('.');
  if (index < 0) throw new ValidationError('Clip must be named <id>.<format>');

  const id = clip.slice(0, index);
  const extension = clip.slice(index + 1) as AudioFormat;
  if (!FORMATS.includes(extension)) {
    throw new ValidationError(`Unsupported audio format: ${extension}`);
  }
  return [id, extension];
}
