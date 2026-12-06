import { elevenLabsSpeechTransport } from './elevenlabs.js';
import { openaiSpeechTransport, type SpeechTransport } from './tts.js';
import { GENDER_VOICES, voiceFor, type CompanionGender } from './voices.js';

export interface ConnectorVoiceSettings {
  openaiApiKey: string;
  ttsModel: string;
  ttsVoice: string;
  genderVoices?: Partial<Record<CompanionGender, string>>;
  elevenLabsApiKey?: string;
  elevenLabsModel?: string;
}
export interface VoiceOption { id: string; label: string; provider: 'openai' | 'elevenlabs' }
export interface ResolvedVoice extends VoiceOption { model: string; voice: string }
const elevenVoices = [
  { id: 'eleven-george', label: 'George', voice: 'JBFqnCBsd6RMkjVDRZzb' },
  { id: 'eleven-sarah', label: 'Sarah', voice: 'EXAVITQu4vr4xnSDxMaL' },
  { id: 'eleven-daniel', label: 'Daniel', voice: 'onwK4e9ZLuTAKqWW03F9' },
] as const;
const openaiVoices = [{ id: 'coral', label: 'Coral' }, { id: 'ash', label: 'Ash' }, { id: 'alloy', label: 'Alloy' }] as const;
export function getVoiceOptions(settings: ConnectorVoiceSettings): VoiceOption[] {
  return settings.elevenLabsApiKey
    ? elevenVoices.map(({ id, label }) => ({ id, label, provider: 'elevenlabs' }))
    : openaiVoices.map(({ id, label }) => ({ id, label, provider: 'openai' }));
}
export function isConfiguredVoiceChoice(settings: ConnectorVoiceSettings, value: unknown): value is string {
  return typeof value === 'string' && getVoiceOptions(settings).some(option => option.id === value);
}
/** Missing/stale choices follow the configured provider default; a provider error never switches voices. */
export function resolveVoice(settings: ConnectorVoiceSettings, choice?: string | null, gender?: string | null): ResolvedVoice {
  if (settings.elevenLabsApiKey) {
    const selected = elevenVoices.find(option => option.id === choice) ?? elevenVoices[0];
    return { ...selected, provider: 'elevenlabs', model: settings.elevenLabsModel || 'eleven_flash_v2_5' };
  }
  const selected = voiceFor(gender, settings.ttsVoice, { ...GENDER_VOICES, ...settings.genderVoices }, choice);
  return { id: selected, label: openaiVoices.find(option => option.id === selected)?.label ?? selected, provider: 'openai', voice: selected, model: settings.ttsModel };
}
export function createSpeechTransport(settings: ConnectorVoiceSettings): SpeechTransport {
  return settings.elevenLabsApiKey ? elevenLabsSpeechTransport({ apiKey: settings.elevenLabsApiKey })
    : openaiSpeechTransport({ apiKey: settings.openaiApiKey });
}

export const VOICE_PREVIEW_TEXT = 'This is the voice you will hear when you call your Kin on Chert.';
/** Fixed text only; no arbitrary user text or conversation is accepted by the preview API. */
export async function createVoicePreview(settings: ConnectorVoiceSettings, choice?: string | null, signal?: AbortSignal,
  transport: SpeechTransport = createSpeechTransport(settings)): Promise<{ bytes: Uint8Array; contentType: 'audio/wav' }> {
  const voice = resolveVoice(settings, choice);
  const deadline = AbortSignal.timeout(20_000);
  const abort = signal ? AbortSignal.any([deadline, signal]) : deadline;
  let response;
  try { response = await transport({ voice: voice.voice, model: voice.model, input: VOICE_PREVIEW_TEXT }, abort); }
  catch { throw new Error('voice_preview_unavailable'); }
  try {
    if (response.status !== 200) throw new Error('voice_preview_unavailable');
    const chunks: Uint8Array[] = []; let length = 0;
    for await (const chunk of response.body) {
      if (abort.aborted || (length += chunk.length) > 4 * 1024 * 1024) throw new Error('voice_preview_unavailable');
      chunks.push(chunk);
    }
    if (abort.aborted || !length || length % 2) throw new Error('voice_preview_unavailable');
    const pcm = Buffer.concat(chunks); const header = Buffer.alloc(44);
    header.write('RIFF', 0); header.writeUInt32LE(36 + length, 4); header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
    header.writeUInt32LE(24000, 24); header.writeUInt32LE(48000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
    header.write('data', 36); header.writeUInt32LE(length, 40);
    return { bytes: Buffer.concat([header, pcm]), contentType: 'audio/wav' };
  } catch { throw new Error('voice_preview_unavailable'); }
  finally { response.discard(); }
}
