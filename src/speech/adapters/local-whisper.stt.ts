import { env } from '../../config/env';
import { AppError } from '../../utils/app-error';
import {
  ISpeechToTextProvider,
  SttProviderName,
  TranscriptionRequest,
  TranscriptionResult,
} from '../stt.types';

/**
 * LocalWhisperSttProvider — a self-hosted, OpenAI-compatible endpoint
 * (whisper.cpp's server, faster-whisper's server, LocalAI).
 *
 * This exists for the same reason local embeddings do: a voice recording
 * of a working session is more sensitive than its transcript, and a
 * deployment that keeps memory local has no reason to ship its audio to
 * a third party. The wire format is OpenAI's, so the only difference
 * from that adapter is the base URL and that no key is required.
 */
export class LocalWhisperSttProvider implements ISpeechToTextProvider {
  readonly name: SttProviderName = 'local-whisper';

  isConfigured(): boolean {
    return Boolean(env.stt.localBaseUrl);
  }

  async transcribe(request: TranscriptionRequest): Promise<TranscriptionResult> {
    if (!this.isConfigured()) {
      throw new AppError('[local-whisper] STT_LOCAL_BASE_URL is not set', 503);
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
      form.append('model', env.stt.localModel);
      form.append('response_format', 'json');
      if (request.language) form.append('language', request.language);

      const response = await fetch(
        `${env.stt.localBaseUrl}/v1/audio/transcriptions`,
        { method: 'POST', body: form, signal: controller.signal },
      );

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new AppError(
          `[local-whisper] returned ${response.status}: ${detail.slice(0, 200)}`,
          response.status >= 500 ? 502 : 400,
        );
      }

      const data = (await response.json()) as { text?: string; language?: string };
      return {
        text: (data.text ?? '').trim(),
        provider: this.name,
        language: data.language ?? null,
        // Local servers rarely report duration; the client knows it anyway.
        durationSeconds: null,
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        throw new AppError(`[local-whisper] timed out after ${env.stt.timeoutMs}ms`, 504);
      }
      throw new AppError(
        `[local-whisper] request failed: ${err instanceof Error ? err.message : String(err)}`,
        502,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
