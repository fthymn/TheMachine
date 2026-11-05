import { env } from '../../config/env';
import { AppError } from '../../utils/app-error';
import {
  ISpeechToTextProvider,
  SttProviderName,
  TranscriptionRequest,
  TranscriptionResult,
} from '../stt.types';

interface WhisperResponse {
  text?: string;
  language?: string;
  duration?: number;
}

/**
 * OpenAISttProvider — /v1/audio/transcriptions.
 *
 * Default for the same reason as synthesis: the key is already there.
 *
 * This endpoint takes multipart/form-data rather than JSON, which is
 * normally where a project reaches for a form-data library. Node 18+
 * ships FormData, Blob and a fetch that serializes them with the right
 * boundary, so the multipart encoding costs nothing — the only care
 * needed is that the filename carries a real extension, because that is
 * what the API uses to pick a decoder.
 */
export class OpenAISttProvider implements ISpeechToTextProvider {
  readonly name: SttProviderName = 'openai';

  isConfigured(): boolean {
    return Boolean(env.providers.openai.apiKey);
  }

  async transcribe(request: TranscriptionRequest): Promise<TranscriptionResult> {
    if (!this.isConfigured()) {
      throw new AppError('[openai-stt] OPENAI_API_KEY is not set', 503);
    }

    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), env.stt.timeoutMs);

    try {
      const form = new FormData();
      form.append(
        'file',
        new Blob([new Uint8Array(request.audio)], { type: request.contentType }),
        request.filename,
      );
      form.append('model', env.stt.model);
      // verbose_json is the only response format that reports the
      // detected language and duration, which the room shows next to a
      // voice message.
      form.append('response_format', 'verbose_json');
      if (request.language) form.append('language', request.language);
      if (request.prompt) form.append('prompt', request.prompt);

      const response = await fetch(
        `${env.providers.openai.baseUrl}/v1/audio/transcriptions`,
        {
          method: 'POST',
          // Content-Type is deliberately unset: fetch must add the
          // multipart boundary itself, and setting it by hand breaks the
          // request in a way that looks like a malformed-audio error.
          headers: { Authorization: `Bearer ${env.providers.openai.apiKey}` },
          body: form,
          signal: controller.signal,
        },
      );

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new AppError(
          `[openai-stt] provider returned ${response.status}: ${detail.slice(0, 200)}`,
          response.status >= 500 ? 502 : 400,
        );
      }

      const data = (await response.json()) as WhisperResponse;
      return {
        text: (data.text ?? '').trim(),
        provider: this.name,
        language: data.language ?? null,
        durationSeconds: typeof data.duration === 'number' ? data.duration : null,
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        throw new AppError(`[openai-stt] timed out after ${env.stt.timeoutMs}ms`, 504);
      }
      throw new AppError(
        `[openai-stt] request failed: ${err instanceof Error ? err.message : String(err)}`,
        502,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
