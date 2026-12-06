import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import type { SpeechTransport, SpeechResponse } from './tts.js';

/** ElevenLabs HTTP audio streaming. PCM is compatible with the call's existing 24 kHz mono frames. */
export function elevenLabsSpeechTransport(options: { apiKey: string; origin?: string }): SpeechTransport {
  const origin = new URL(options.origin ?? 'https://api.elevenlabs.io');
  if (origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
    (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname))))
    throw new Error('invalid_speech_origin');
  const secure = origin.protocol === 'https:';
  const pool = secure ? new HttpsAgent({ keepAlive: true, maxFreeSockets: 4, timeout: 60_000 })
    : new HttpAgent({ keepAlive: true, maxFreeSockets: 4, timeout: 60_000 });
  const send = secure ? httpsRequest : httpRequest;
  return (request, signal) => new Promise<SpeechResponse>((resolve, reject) => {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(request.voice)) { reject(new Error('invalid_speech_voice')); return; }
    const url = new URL(`/v1/text-to-speech/${request.voice}/stream?output_format=pcm_24000`, origin);
    const body = JSON.stringify({ text: request.input, model_id: request.model });
    const req = send(url, {
      method: 'POST', agent: pool, signal,
      headers: { 'xi-api-key': options.apiKey, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (res: IncomingMessage) => resolve({ status: res.statusCode ?? 0, body: res, discard: () => res.destroy() }));
    // Do not follow redirects: neither speech nor the key can be forwarded to another origin.
    req.on('error', () => reject(new Error('speech_request_failed')));
    req.end(body);
  });
}
