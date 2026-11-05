import { NextFunction, Request, Response } from 'express';
import { env } from '../config/env';
import { speechService } from '../speech/speech.service';
import { speechRegistry } from '../speech/speech.registry';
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

  /** GET /api/speech/status — which voice providers are usable. */
  status(_req: Request, res: Response, next: NextFunction): void {
    try {
      sendSuccess(res, {
        enabled: speechService.enabled,
        configured: speechService.isConfigured(),
        providers: speechRegistry.status(),
      });
    } catch (err) {
      next(err);
    }
  }
}

export const speechController = new SpeechController();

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
