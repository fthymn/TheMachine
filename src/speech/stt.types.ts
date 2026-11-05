/**
 * stt.types.ts
 * ------------------------------------------------------------------
 * Speech-to-text, behind its own seam.
 *
 * Separate from ISpeechProvider rather than bolted onto it: synthesis
 * and transcription are different capabilities with different providers
 * (a deployment may well use OpenAI for one and a local Whisper for the
 * other), and one interface covering both would force every adapter to
 * implement half of something.
 */

export type SttProviderName = 'openai' | 'local-whisper';

export interface TranscriptionRequest {
  audio: Buffer;
  /** Original filename or a synthetic one — providers infer the codec from it. */
  filename: string;
  /** MIME type of the audio. */
  contentType: string;
  /** BCP-47 hint, e.g. 'tr'. Omitted means auto-detect. */
  language?: string;
  /**
   * Domain vocabulary that improves recognition of names the model has
   * never seen — agent names, product terms. Providers that cannot take
   * a prompt ignore it.
   */
  prompt?: string;
}

export interface TranscriptionResult {
  text: string;
  provider: SttProviderName;
  /** Detected language when the provider reports one. */
  language: string | null;
  /** Audio duration in seconds when the provider reports it. */
  durationSeconds: number | null;
  latencyMs: number;
}

export interface ISpeechToTextProvider {
  readonly name: SttProviderName;
  isConfigured(): boolean;
  transcribe(request: TranscriptionRequest): Promise<TranscriptionResult>;
}
