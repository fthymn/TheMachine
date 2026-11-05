import { env } from '../../config/env';
import { AppError } from '../../utils/app-error';
import {
  ISpeechProvider,
  SpeechProviderName,
  SynthesisRequest,
  SynthesisResult,
} from '../speech.types';

/**
 * OpenAISpeechProvider — /v1/audio/speech.
 *
 * The default provider, chosen for one reason that outweighs voice
 * quality: a room with a GPT agent already has OPENAI_API_KEY set, so
 * speech costs zero new credentials, zero new accounts and zero new
 * billing relationships. For a platform whose point is that it runs
 * autonomously, the setup step that never has to happen is worth more
 * than a marginally better voice.
 *
 * Vendor traits: the voice is a name from a fixed set, the format is
 * `response_format`, and the response body is raw audio rather than JSON.
 */
export class OpenAISpeechProvider implements ISpeechProvider {
  readonly name: SpeechProviderName = 'openai';

  isConfigured(): boolean {
    return Boolean(env.providers.openai.apiKey);
  }

  defaultVoices(): string[] {
    // Deliberately ordered so the first four are audibly distinct from
    // each other — four agents in one room have to be tellable apart.
    return ['onyx', 'nova', 'fable', 'alloy', 'echo', 'shimmer'];
  }

  async synthesize(request: SynthesisRequest): Promise<SynthesisResult> {
    if (!this.isConfigured()) {
      throw new AppError('[openai-speech] OPENAI_API_KEY is not set', 503);
    }

    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), env.speech.timeoutMs);

    try {
      const response = await fetch(`${env.providers.openai.baseUrl}/v1/audio/speech`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.providers.openai.apiKey}`,
        },
        body: JSON.stringify({
          model: request.model,
          voice: request.voice,
          input: request.text,
          response_format: request.format,
          ...(request.speed !== undefined ? { speed: request.speed } : {}),
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new AppError(
          `[openai-speech] provider returned ${response.status}: ${detail.slice(0, 200)}`,
          response.status >= 500 ? 502 : 400,
        );
      }

      const audio = Buffer.from(await response.arrayBuffer());
      return {
        audio,
        format: request.format,
        provider: this.name,
        voice: request.voice,
        latencyMs: Date.now() - startedAt,
        byteLength: audio.byteLength,
      };
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        throw new AppError(`[openai-speech] timed out after ${env.speech.timeoutMs}ms`, 504);
      }
      throw new AppError(
        `[openai-speech] request failed: ${err instanceof Error ? err.message : String(err)}`,
        502,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
