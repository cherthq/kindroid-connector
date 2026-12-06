import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server, type RequestListener } from 'node:http';
import { initializeLogger, loggerOptions } from '@livekit/agents';
import { elevenLabsSpeechTransport } from '../src/voice/elevenlabs.js';
import { StreamingSpeech, type SpeechTransport } from '../src/voice/tts.js';
import { createVoicePreview, getVoiceOptions, isConfiguredVoiceChoice, resolveVoice, VOICE_PREVIEW_TEXT } from '../src/voice/provider.js';

if (!loggerOptions()) initializeLogger({ pretty: false, level: 'silent' });
const settings = { openaiApiKey: 'synthetic-openai-key', ttsModel: 'test-openai-model', ttsVoice: 'coral', elevenLabsApiKey: 'synthetic-eleven-key' };
const servers: Server[] = [];
const streams: Array<{ close(): void | Promise<void> }> = [];
afterEach(async () => {
  for (const stream of streams.splice(0)) await stream.close();
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
async function local(handler: RequestListener) {
  const server = createServer(handler); servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('invalid_test_listener');
  return `http://127.0.0.1:${address.port}`;
}
const connection = { maxRetry: 0, retryIntervalMs: 1, timeoutMs: 1000 };

describe('ElevenLabs speech selection', () => {
  it('offers only configured provider choices and defaults to a documented stock voice', () => {
    expect(getVoiceOptions(settings).map(v => v.id)).toEqual(['eleven-george', 'eleven-sarah', 'eleven-daniel']);
    expect(resolveVoice(settings)).toMatchObject({ provider: 'elevenlabs', model: 'eleven_flash_v2_5', voice: 'JBFqnCBsd6RMkjVDRZzb' });
    expect(resolveVoice(settings, 'eleven-sarah')).toMatchObject({ provider: 'elevenlabs', voice: 'EXAVITQu4vr4xnSDxMaL' });
    expect(resolveVoice({ ...settings, elevenLabsModel: 'test-model' }, 'eleven-daniel').model).toBe('test-model');
    expect(isConfiguredVoiceChoice(settings, 'coral')).toBe(false);
    expect(isConfiguredVoiceChoice(settings, 'eleven-sarah')).toBe(true);
    expect(resolveVoice(settings, 'coral').id).toBe('eleven-george');
    expect(JSON.stringify(getVoiceOptions(settings))).not.toContain('synthetic');
  });
  it('preserves OpenAI defaults and explicit selection when no ElevenLabs key is configured', () => {
    const fallback = { ...settings, elevenLabsApiKey: undefined };
    expect(getVoiceOptions(fallback).map(v => v.id)).toEqual(['coral', 'ash', 'alloy']);
    expect(resolveVoice(fallback, null, 'male')).toMatchObject({ provider: 'openai', voice: 'ash', model: 'test-openai-model' });
    expect(resolveVoice(fallback, 'alloy', 'female').voice).toBe('alloy');
    expect(isConfiguredVoiceChoice(fallback, 'eleven-george')).toBe(false);
  });
});

describe('HTTP streaming speech', () => {
  it('emits PCM frames before the provider finishes and sends ElevenLabs parameters without OpenAI credentials', async () => {
    const finish = deferred<void>(); let received: { url?: string; key?: string; authorization?: string; body?: unknown } = {};
    const origin = await local(async (req, res) => {
      let body = ''; for await (const chunk of req) body += chunk;
      received = { url: req.url, key: req.headers['xi-api-key'] as string, authorization: req.headers.authorization, body: JSON.parse(body) };
      res.writeHead(200, { 'content-type': 'audio/pcm' }); res.write(Buffer.alloc(960));
      await finish.promise; res.end(Buffer.alloc(240));
    });
    const speech = new StreamingSpeech({ transport: elevenLabsSpeechTransport({ apiKey: 'synthetic-eleven-key', origin }), model: 'eleven_flash_v2_5', voice: 'JBFqnCBsd6RMkjVDRZzb', provider: 'elevenlabs' });
    streams.push(speech); const source = speech.synthesize('Synthetic test.', connection); streams.push(source);
    const first = await source.next(); expect(first.done).toBe(false);
    expect(first.value?.frame.samplesPerChannel).toBe(480); expect(first.value?.frame.sampleRate).toBe(24000);
    expect(speech.provider).toBe('elevenlabs');
    expect(received).toEqual({ url: '/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb/stream?output_format=pcm_24000', key: 'synthetic-eleven-key', authorization: undefined, body: { text: 'Synthetic test.', model_id: 'eleven_flash_v2_5' } });
    finish.resolve(); const tail = await source.next(); expect(tail.value?.frame.samplesPerChannel).toBe(120);
    expect((await source.next()).done).toBe(true); expect(source.error).toBeUndefined();
  });
  it('aborts an in-progress response instead of continuing to consume audio', async () => {
    const closed = deferred<void>();
    const origin = await local((_req, res) => { res.on('close', () => closed.resolve()); res.writeHead(200); res.write(Buffer.alloc(960)); });
    const transport = elevenLabsSpeechTransport({ apiKey: 'synthetic', origin }); const stop = new AbortController();
    const response = await transport({ model: 'test', voice: 'testvoice', input: 'Test.' }, stop.signal);
    const iterator = response.body[Symbol.asyncIterator](); expect((await iterator.next()).done).toBe(false);
    stop.abort(); await closed.promise; await expect(iterator.next()).rejects.toThrow();
  });
  it('does not follow redirects or forward the credential to the redirect destination', async () => {
    let destinationRequests = 0;
    const destination = await local((_req, res) => { destinationRequests++; res.end(); });
    const origin = await local((_req, res) => { res.writeHead(302, { location: destination }); res.end(); });
    const response = await elevenLabsSpeechTransport({ apiKey: 'synthetic', origin })({ model: 'test', voice: 'testvoice', input: 'Test.' }, AbortSignal.timeout(1000));
    expect(response.status).toBe(302); response.discard(); expect(destinationRequests).toBe(0);
  });
  it('reports provider refusal generically without fallback or diagnostic disclosure', async () => {
    const transport = vi.fn<SpeechTransport>(async () => ({ status: 401, body: (async function* () { yield Buffer.from('private diagnostic and token'); })(), discard: vi.fn() }));
    const speech = new StreamingSpeech({ transport, model: 'test', voice: 'test', provider: 'elevenlabs' }); streams.push(speech);
    const source = speech.synthesize('Test.', connection); streams.push(source); for await (const _frame of source) { throw new Error('unexpected_audio'); }
    expect(source.error?.message).toBe('speech request refused'); expect(transport).toHaveBeenCalledOnce();
  });
  it('never retries a broken stream after emitting audio', async () => {
    const transport = vi.fn<SpeechTransport>(async () => ({ status: 200, body: (async function* () { yield Buffer.alloc(960); throw new Error('provider private failure'); })(), discard: vi.fn() }));
    const speech = new StreamingSpeech({ transport, model: 'test', voice: 'test', provider: 'elevenlabs' }); streams.push(speech);
    const source = speech.synthesize('Test.', { ...connection, maxRetry: 3 }); streams.push(source);
    let frames = 0; for await (const _frame of source) frames++;
    expect(frames).toBe(1); expect(transport).toHaveBeenCalledOnce(); expect(source.error?.message).toBe('speech stream broke');
  });
});

describe('selected voice previews', () => {
  it('uses the selected voice and fixed sample and produces a playable PCM WAV header', async () => {
    const discard = vi.fn(); const transport = vi.fn<SpeechTransport>(async () => ({ status: 200, body: (async function* () { yield Buffer.alloc(960); yield Buffer.alloc(480); })(), discard }));
    const result = await createVoicePreview(settings, 'eleven-sarah', undefined, transport);
    expect(transport.mock.calls[0]?.[0]).toEqual({ voice: 'EXAVITQu4vr4xnSDxMaL', model: 'eleven_flash_v2_5', input: VOICE_PREVIEW_TEXT });
    const wav = Buffer.from(result.bytes); expect(result.contentType).toBe('audio/wav'); expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(24000); expect(wav.readUInt32LE(40)).toBe(1440); expect(wav.length).toBe(1484); expect(discard).toHaveBeenCalledOnce();
  });
  it.each([0, 3, 4 * 1024 * 1024 + 2])('rejects empty, partial or oversized PCM (%s bytes)', async length => {
    const discard = vi.fn(); const transport: SpeechTransport = async () => ({ status: 200, body: (async function* () { yield Buffer.alloc(length); })(), discard });
    await expect(createVoicePreview(settings, undefined, undefined, transport)).rejects.toThrow('voice_preview_unavailable'); expect(discard).toHaveBeenCalledOnce();
  });
});
