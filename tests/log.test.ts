import { describe, expect, it } from 'vitest';
import { createLogger, redact } from '../src/log.js';

describe('operational log redaction', () => {
  it('retains only explicitly allowed finite call measurements and safe correlation fields', () => {
    expect(redact({
      call_id: '11111111-1111-4111-8111-111111111111', turns: 2, interruptions: 1,
      reply_audio_estimate_p50_ms: 3200, reply_audio_estimate_max_ms: 5000,
      kindroid_p50_ms: 2000, kindroid_first_response_p50_ms: 900, greeting_prepared: 1, reason: 'call_ended',
      count: Infinity, duration_ms: NaN, notices: '2', arbitrary_number: 123,
      transcript: 'private caller speech', reply: 'private Kin speech', prompt: 'private prompt',
      token: 'secret', authorization: 'Bearer secret', phone: '+15555550101',
      webhook: 'https://private.example/secret', nested: { token: 'secret' },
    })).toEqual({ call_id: '11111111-1111-4111-8111-111111111111', turns: 2, interruptions: 1,
      reply_audio_estimate_p50_ms: 3200, reply_audio_estimate_max_ms: 5000,
      kindroid_p50_ms: 2000, kindroid_first_response_p50_ms: 900, greeting_prepared: 1, reason: 'call_ended' });
  });

  it('does not let provider error text or metadata overwrite structured log fields', () => {
    const lines: string[] = []; const log = createLogger((line) => lines.push(line));
    log.error('provider response includes secret', { event: 'stolen', level: 'stolen', at: 'stolen',
      error: 'Authorization: Bearer secret', status: 'failed', call_id: 'https://private.example/token', payload: 'secret' });
    const result = JSON.parse(lines[0]!);
    expect(result).toMatchObject({ event: 'invalid_event', level: 'error', status: 'failed' });
    expect(Object.keys(result).sort()).toEqual(['at', 'event', 'level', 'status']);
    expect(Number.isNaN(Date.parse(result.at))).toBe(false);
    expect(lines[0]).not.toContain('secret');
  });
});
