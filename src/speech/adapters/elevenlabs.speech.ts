import { env } from '../../config/env';
import { AppError } from '../../utils/app-error';
import {
  AudioFormat,
  ISpeechProvider,
  SpeechProviderName,
  SynthesisRequest,
  SynthesisResult,
} from '../speech.types';

/**
 * ElevenLabsSpeechProvider — the quality option.
 *
 * Kept alongside OpenAI rather than instead of it: this is the provider
 * to switch to when a room is demoed or recorded and the voices carry
 * the impression. It costs an extra account, which is exactly why it is
 * not the default.
 *
 * Vendor traits: the voice id goes in the URL path rather than the body,
 * the output format is an enum string like `mp3_44100_128`, and tuning
 * lives under `voice_settings`.
 */
export class ElevenLabsSpeechProvider implements ISpeechProvider {
  readonly name: SpeechProviderName = 'elevenlabs';

  isConfigured(): boolean {
    return Boolean(env.providers.elevenlabs.apiKey);
  }

  defaultVoices(): string[] {
    // Public stock voice ids; any custom voice id works here too.
    return [
      'pNInz6obpgDQGcFmaJgB', // Adam
      'EXAVITQu4vr4xnSDxMaL', // Bella
      'VR6AewLTigWG4xSOukaG', // Arnold
      '21m00Tcm4TlvDq8ikWAM', // Rachel
    ];
  }

  async synthesize(request: SynthesisRequest): Promise<SynthesisResult> {
    if (!this.isConfigured()) {
      throw new AppError('[elevenlabs] ELEVENLABS_API_KEY is not set', 503);
    }

    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), env.speech.timeoutMs);

    try {
      const url =
        `${env.providers.elevenlabs.baseUrl}/v1/text-to-speech/` +
        `${encodeURIComponent(request.voice)}?output_format=${outputFormat(request.format)}`;

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'xi-api-key': env.providers.elevenlabs.apiKey,
        },
        body: JSON.stringify({
          text: request.text,
          model_id: request.model,
          voice_settings: { stability: 0.5, similarity_boost: 0.75 },
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new AppError(
          `[elevenlabs] provider returned ${response.status}: ${detail.slice(0, 200)}`,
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
        throw new AppError(`[elevenlabs] timed out after ${env.speech.timeoutMs}ms`, 504);
      }
      throw new AppError(
        `[elevenlabs] request failed: ${err instanceof Error ? err.message : String(err)}`,
        502,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

/** ElevenLabs takes a composite format string rather than a bare extension. */
function outputFormat(format: AudioFormat): string {
  switch (format) {
    case 'mp3':
      return 'mp3_44100_128';
    case 'wav':
      return 'pcm_44100';
    case 'opus':
      return 'opus_48000_128';
  }
}
