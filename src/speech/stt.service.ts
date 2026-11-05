import { env } from '../config/env';
import { Agent } from '../models';
import { AppError, ValidationError } from '../utils/app-error';
import { ISpeechToTextProvider, SttProviderName, TranscriptionResult } from './stt.types';
import { OpenAISttProvider } from './adapters/openai.stt';
import { LocalWhisperSttProvider } from './adapters/local-whisper.stt';

/** Audio types the room accepts, mapped to the extension a provider needs. */
const ACCEPTED: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'mp4',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
};

/**
 * SpeechToTextService — turns the operator's voice into a room message.
 *
 * Unlike synthesis, this is NOT best-effort. Synthesis failing costs a
 * reply its audio while the text still lands; transcription failing
 * means the operator said something and the room has no idea what. So
 * this surfaces errors rather than degrading to silence — the client has
 * to be able to tell the person their message did not get through.
 */
export class SpeechToTextService {
  private readonly providers = new Map<SttProviderName, ISpeechToTextProvider>();

  constructor() {
    this.register(new OpenAISttProvider());
    this.register(new LocalWhisperSttProvider());
  }

  register(provider: ISpeechToTextProvider): void {
    this.providers.set(provider.name, provider);
  }

  get enabled(): boolean {
    return env.stt.enabled;
  }

  isConfigured(): boolean {
    return this.enabled && this.provider().isConfigured();
  }

  status(): Array<{ provider: SttProviderName; configured: boolean }> {
    return [...this.providers.values()].map((p) => ({
      provider: p.name,
      configured: p.isConfigured(),
    }));
  }

  /**
   * Transcribes an uploaded recording.
   *
   * The roster is passed so agent names can be fed to the provider as
   * vocabulary: without it "Sonnet" reliably comes back as "sonnet",
   * "sonnet?" or "Sonet", and an @mention that does not match an agent
   * silently changes the routing of the message.
   */
  async transcribe(
    audio: Buffer,
    contentType: string,
    roster: Agent[] = [],
    language?: string,
  ): Promise<TranscriptionResult> {
    if (!this.enabled) {
      throw new AppError('Speech-to-text is disabled on this deployment', 503);
    }
    if (audio.byteLength === 0) {
      throw new ValidationError('Request body was empty — expected audio bytes');
    }
    if (audio.byteLength > env.stt.maxBytes) {
      throw new ValidationError(
        `Audio is ${audio.byteLength} bytes; the limit is ${env.stt.maxBytes}`,
      );
    }

    const normalized = contentType.split(';')[0].trim().toLowerCase();
    const extension = ACCEPTED[normalized];
    if (!extension) {
      throw new ValidationError(
        `Unsupported audio type "${normalized}". Accepted: ${Object.keys(ACCEPTED).join(', ')}`,
      );
    }

    const result = await this.provider().transcribe({
      audio,
      filename: `recording.${extension}`,
      contentType: normalized,
      ...(language ? { language } : env.stt.language ? { language: env.stt.language } : {}),
      ...(roster.length ? { prompt: this.vocabulary(roster) } : {}),
    });

    if (!result.text) {
      // Silence or noise. A room message of "" would be worse than an error.
      throw new AppError('No speech was detected in the recording', 422);
    }
    return result;
  }

  /** Names and titles, as a hint the provider can bias recognition toward. */
  private vocabulary(roster: Agent[]): string {
    const names = roster.map((agent) => `${agent.name} (${agent.title})`).join(', ');
    return `Participants in this conversation: ${names}.`;
  }

  private provider(): ISpeechToTextProvider {
    const provider = this.providers.get(env.stt.provider);
    if (!provider) {
      throw new AppError(`No speech-to-text provider registered for "${env.stt.provider}"`, 501);
    }
    return provider;
  }
}

export const sttService = new SpeechToTextService();
