/**
 * speech.types.ts
 * ------------------------------------------------------------------
 * Text-to-speech, behind the same kind of seam as the model providers.
 *
 * `IAgentRuntime` proved the shape: one neutral contract, vendor
 * peculiarities confined to adapters, and adding a provider is one class
 * rather than a refactor. Speech gets the same treatment because voice
 * vendors differ in exactly the ways that leak — one takes a voice name,
 * another a voice id in the URL path; one returns MP3 by default,
 * another needs it asked for.
 */

export type SpeechProviderName = 'openai' | 'elevenlabs';

/** Audio formats the room serves. MP3 because every mobile client plays it. */
export type AudioFormat = 'mp3' | 'wav' | 'opus';

export interface SynthesisRequest {
  text: string;
  /** Provider-specific voice identifier. */
  voice: string;
  /** Provider-specific model identifier. */
  model: string;
  format: AudioFormat;
  /** 1.0 is normal; providers that cannot vary rate ignore it. */
  speed?: number;
}

export interface SynthesisResult {
  audio: Buffer;
  format: AudioFormat;
  provider: SpeechProviderName;
  voice: string;
  /** Wall-clock duration of the provider call. */
  latencyMs: number;
  byteLength: number;
}

export interface ISpeechProvider {
  readonly name: SpeechProviderName;
  isConfigured(): boolean;
  /** Returns the encoded audio bytes. Throws AppError on provider failure. */
  synthesize(request: SynthesisRequest): Promise<SynthesisResult>;
  /** Voice ids this provider offers, for assigning distinct voices to agents. */
  defaultVoices(): string[];
}
