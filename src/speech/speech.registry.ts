import { AppError } from '../utils/app-error';
import { ISpeechProvider, SpeechProviderName } from './speech.types';
import { OpenAISpeechProvider } from './adapters/openai.speech';
import { ElevenLabsSpeechProvider } from './adapters/elevenlabs.speech';

/**
 * SpeechRegistry — resolves a provider name to its adapter.
 *
 * Same pattern as RuntimeRegistry, including `register` being public so
 * tests can inject a fake and never touch the network.
 */
class SpeechRegistry {
  private readonly providers = new Map<SpeechProviderName, ISpeechProvider>();

  constructor() {
    this.register(new OpenAISpeechProvider());
    this.register(new ElevenLabsSpeechProvider());
  }

  register(provider: ISpeechProvider): void {
    this.providers.set(provider.name, provider);
  }

  get(name: SpeechProviderName): ISpeechProvider {
    const provider = this.providers.get(name);
    if (!provider) throw new AppError(`No speech provider registered for "${name}"`, 501);
    return provider;
  }

  status(): Array<{ provider: SpeechProviderName; configured: boolean; voices: number }> {
    return [...this.providers.values()].map((p) => ({
      provider: p.name,
      configured: p.isConfigured(),
      voices: p.defaultVoices().length,
    }));
  }
}

export const speechRegistry = new SpeechRegistry();
