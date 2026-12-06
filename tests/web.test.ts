import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import QRCode from 'qrcode';
import { createApp, type WebServices, type WebView } from '../src/web/app.js';
import { page } from '../src/web/pages.js';
import { ASSETS, PREVIEW } from '../src/web/assets.js';

const origin = 'https://kindroid.example';
const ready: WebView = {
  step: 'ready', projectName: 'Test project', kin: { id: 'test-kin', name: 'Test Kin' },
  line: '+15555550123', ownerLast4: '0123', callsEnabled: true, activationAvailable: true, outboundAvailable: true, voice: 'connector', minutesLeft: 12,
  nativeEnabled: true,
};

function fixture(initial: WebView = { step: 'start' }, callbacks?: Hono) {
  let view = initial;
  const services: WebServices = {
    status: vi.fn(async () => view), startLogin: vi.fn(async () => {}), pollLogin: vi.fn(async () => {}),
    selectKin: vi.fn(async () => {}), activate: vi.fn(async () => {}), setVoice: vi.fn(async () => {}),
    setPolicy: vi.fn(async () => {}), requestCallback: vi.fn(async () => {}), disconnect: vi.fn(async () => {}),
    bundle: vi.fn(async () => ({ filename: 'kindroid-app.tar.gz', bytes: new Uint8Array([1, 2, 3]) })),
    voicePreview: vi.fn(async () => new Uint8Array(Buffer.from('ID3test'))),
  };
  const app = createApp(services, { publicOrigin: origin, sessionSecret: 'test-session-secret-'.repeat(3) }, callbacks);
  let cookie = ''; let csrf = '';
  const get = async (path = '/') => {
    const response = await app.request(`${origin}${path}`, { headers: cookie ? { cookie } : {} });
    const value = response.headers.get('set-cookie');
    if (value) cookie = value.split(';')[0]!;
    const text = await response.clone().text();
    csrf = text.match(/name="csrf-token" content="([^"]+)"/)?.[1] ?? csrf;
    return response;
  };
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => app.request(`${origin}${path}`, {
    method: 'POST', headers: { cookie, origin, 'x-csrf-token': csrf, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  return { services, app, get, post, setView: (next: WebView) => { view = next; } };
}

describe('public metadata and static assets', () => {
  it('serves original preview bytes publicly with digest caching and Kindroid metadata', async () => {
    const f = fixture();
    const response = await f.app.request(`${origin}${PREVIEW.src}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes.equals(readFileSync('assets/nomi-preview.png'))).toBe(true);
    expect(bytes.readUInt32BE(16)).toBe(894); expect(bytes.readUInt32BE(20)).toBe(644);
    const html = await (await f.app.request(`${origin}/`, { headers: { host: 'attacker.example', 'x-forwarded-host': 'attacker.example' } })).text();
    expect(html).toContain(`href="${origin}/"`);
    expect(html).toContain('Call your Kindroid Kin with Chert');
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
    expect(html).toContain(`href="${PREVIEW.src}"`);
    expect(html).not.toContain('attacker.example');
    expect(html).not.toContain('Text your Nomi');
    expect(ASSETS.size).toBe(2);
  });

  it('keeps health static and unknown assets unavailable', async () => {
    const f = fixture();
    const response = await f.app.request(`${origin}/health`);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get('set-cookie')).toBeNull();
    expect((await f.app.request(`${origin}/assets/unknown.png`)).status).toBe(404);
    expect(f.services.status).not.toHaveBeenCalled();
  });
});

describe('browser authentication and callback isolation', () => {
  it('uses signed secure cookies, CSP nonces, and no-store owner pages', async () => {
    const f = fixture(); const response = await f.get(); const html = await response.text();
    expect(response.headers.get('set-cookie')).toMatch(/^__Host-kindroid_setup=/);
    expect(response.headers.get('set-cookie')).toContain('HttpOnly');
    expect(response.headers.get('set-cookie')).toContain('Secure');
    expect(response.headers.get('set-cookie')).toContain('SameSite=Lax');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const nonce = html.match(/<style nonce="([^"]+)">/)?.[1];
    expect(response.headers.get('content-security-policy')).toContain(`script-src 'nonce-${nonce}'`);
    expect(response.headers.get('content-security-policy')).toContain("media-src 'self'");
    expect(html).not.toMatch(/\s(?:onclick|onload|style)=/);
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('refuses absent, forged or cross-origin browser authorization before effects', async () => {
    const f = fixture();
    expect((await f.post('/setup/start', {})).status).toBe(403);
    await f.get();
    const invalidHeaders: Record<string, string>[] = [{ origin: 'https://attacker.example' }, { 'x-csrf-token': 'incorrect' }, { cookie: '__Host-kindroid_setup=forged' }];
    for (const headers of invalidHeaders) {
      expect((await f.post('/setup/start', {}, headers)).status).toBe(403);
    }
    expect(f.services.startLogin).not.toHaveBeenCalled();
    expect((await f.post('/setup/start', {})).status).toBe(200);
    expect(f.services.startLogin).toHaveBeenCalledOnce();
  });

  it('mounts separately authenticated app callbacks before browser CSRF', async () => {
    const callbacks = new Hono();
    callbacks.post('/v1/test', (c) => c.req.header('authorization') === 'Bearer app-test' ? c.json({ ok: true }) : c.json({ error: 'unauthorized' }, 401));
    const f = fixture({ step: 'start' }, callbacks);
    expect((await f.app.request(`${origin}/v1/test`, { method: 'POST', headers: { authorization: 'Bearer app-test' } })).status).toBe(200);
    expect((await f.app.request(`${origin}/v1/test`, { method: 'POST' })).status).toBe(401);
    expect(f.services.status).not.toHaveBeenCalled();
  });

  it('never exposes raw upstream errors or unsafe sign-in URLs', async () => {
    const f = fixture(); await f.get();
    vi.mocked(f.services.startLogin).mockRejectedValue(new Error('private-token-and-upstream-body'));
    const response = await f.post('/setup/start', {});
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain('private-token-and-upstream-body');
    f.setView({ step: 'signin', login: { url: 'javascript:alert(1)', code: 'ABC', expiresAt: Date.now() + 60_000 } });
    expect((await f.get()).status).toBe(400);
  });
});

describe('Kin selection, pairing and settings', () => {
  it('renders no provider-key input and accepts only explicit Kin fields', async () => {
    const f = fixture({ step: 'kin', voice: 'connector', nativeEnabled: true });
    const html = await (await f.get()).text();
    expect(html).toContain("Your Kindroid API key stays");
    expect(html).not.toMatch(/name="(?:key|apiKey|kindroidKey)"/);
    expect((await f.post('/setup/kin', { kinId: 'test-kin', kinName: 'Test Kin', voice: 'connector' })).status).toBe(200);
    expect(f.services.selectKin).toHaveBeenCalledWith(expect.any(String), 'test-kin', 'Test Kin', 'connector');
    expect((await f.post('/setup/kin', { kinId: 'test-kin', kinName: 'Test Kin', voice: 'connector', apiKey: 'never-accepted' })).status).toBe(400);
    expect((await f.post('/setup/kin', { kinId: 'bad/url', kinName: 'Name', voice: 'connector' })).status).toBe(400);
    expect((await f.post('/setup/kin', { kinId: 'test-kin', kinName: 'Bad\nname', voice: 'connector' })).status).toBe(400);
    expect(f.services.selectKin).toHaveBeenCalledOnce();
  });

  it('shows pairing credential only at the pairing step and downloads session-bound files', async () => {
    const f = fixture({ ...ready, step: 'pair', appToken: 'pairing-secret-test', expiresAt: Date.now() + 60_000 });
    const html = await (await f.get()).text();
    expect(html).toContain('value="pairing-secret-test"');
    expect(html).toContain('type="password"');
    expect(html).toContain('private installation');
    expect(html).not.toMatch(/href="[^"]*pairing-secret-test/);
    const bundle = await f.get('/setup/bundle');
    expect(bundle.status).toBe(200); expect(bundle.headers.get('cache-control')).toBe('no-store');
    expect(bundle.headers.get('content-disposition')).toContain('kindroid-app.tar.gz');
    f.setView({ ...ready, appToken: 'pairing-secret-test' });
    expect(await (await f.get()).text()).not.toContain('pairing-secret-test');
    f.setView({ step: 'start' });
    expect((await f.get('/setup/bundle')).status).toBe(404);
  });

  it('defaults outbound off and accepts only owner-facing policy fields', async () => {
    const f = fixture(ready); const html = await (await f.get()).text();
    expect(html).toMatch(/name="enabled" value="true"\s*>/);
    expect(html).not.toContain('Have my Kin call me now');
    const policy = { enabled: true, timezone: 'America/New_York', quietStart: '22:00', quietEnd: '08:00' };
    expect((await f.post('/setup/policy', policy)).status).toBe(200);
    expect(f.services.setPolicy).toHaveBeenCalledWith(expect.any(String), policy);
    for (const invalid of [{ ...policy, enabled: 'true' }, { ...policy, timezone: 'not/a-zone' }, { ...policy, quietStart: '25:00' }, { ...policy, dailyCap: 999 }, { ...policy, destination: '+15555550124' }]) {
      expect((await f.post('/setup/policy', invalid)).status).toBe(400);
    }
    expect(f.services.setPolicy).toHaveBeenCalledOnce();
  });

  it('offers a visible off switch, quiet hours and callback only when opted in', async () => {
    const f = fixture({ ...ready, outbound: { enabled: true, timezone: 'Europe/London', quietStart: '22:00', quietEnd: '08:00', cooldownSeconds: 3600, dailyCap: 3, version: 1 } });
    const html = await (await f.get()).text();
    expect(html).toContain('Have my Kin call me now');
    expect(html).toContain('Turn off calls from my Kin');
    expect(html).toContain('Ending in 0123');
    expect((await f.post('/setup/callback', {})).status).toBe(200);
    expect((await f.post('/disconnect', {})).status).toBe(200);
    expect(f.services.requestCallback).toHaveBeenCalledOnce();
    expect(f.services.disconnect).toHaveBeenCalledOnce();
  });
});

describe('call assets and voice disclosures', () => {
  it('uses FaceTime Audio consistently in the call button and QR', async () => {
    const spy = vi.spyOn(QRCode, 'toString');
    const f = fixture(ready); const html = await (await f.get()).text();
    expect(html).toContain('href="facetime-audio:%2B15555550123"');
    const qr = await f.get('/qr.svg');
    expect(qr.status).toBe(200); expect(await qr.text()).toContain('<svg');
    expect(spy).toHaveBeenCalledWith('facetime-audio:%2B15555550123', expect.any(Object));
    spy.mockRestore();
    f.setView({ ...ready, callsEnabled: false });
    expect((await f.get('/qr.svg')).status).toBe(404);
    expect((await f.get('/contact.vcf')).status).toBe(404);
  });

  it('escapes contact values and never creates injected vCard fields', async () => {
    const f = fixture({ ...ready, kin: { id: 'test-kin', name: 'Test, Kin;\nTEL:injected' } });
    const text = await (await f.get('/contact.vcf')).text();
    expect(text).toContain('FN:Test\\, Kin\\;\\nTEL:injected');
    expect(text.match(/\r\nTEL;/g)).toHaveLength(1);
    f.setView({ ...ready, line: 'javascript:bad' });
    expect((await f.get('/contact.vcf')).status).toBe(404);
    expect(await (await f.get()).text()).not.toContain('href="facetime-audio:');
  });

  it('provides the connector sample and directs native preview to the Kindroid app panel', async () => {
    const f = fixture(ready); await f.get();
    expect((await f.get('/voice-preview')).status).toBe(200);
    f.setView({ ...ready, voice: 'native', nativePreviewAvailable: false });
    const html = await (await f.get()).text();
    expect(html).toContain('Kindroid audio credits');
    expect(html).toContain('Preview native voice');
    expect(html).toContain('does not add a message to your chat');
    expect(html).not.toContain('<audio');
    expect((await f.get('/voice-preview')).status).toBe(404);
    expect(f.services.voicePreview).toHaveBeenCalledOnce();
  });

  it('escapes dynamic text in every setup stage and explains removal', () => {
    const html = page({ ...ready, kin: { id: 'test-kin', name: '<script>alert(1)</script>' }, notice: '<img onerror=x>' }, 'nonce', 'csrf', origin);
    expect(html).not.toContain('<script>alert(1)');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<img onerror=x>');
    expect(page({ step: 'disconnected' }, 'nonce', 'csrf', origin)).toContain('remove the calling app');
  });
});


describe('setup without pilot call access', () => {
  it('shows paired setup completion, hides call activation, and allows disconnect', async () => {
    const f=fixture({...ready,step:'pair',paired:true,callsEnabled:false,activationAvailable:false,outboundAvailable:false});
    const html=await (await f.get()).text();
    expect(html).toContain('Setup complete');expect(html).toContain('Calls are paused');
    expect(html).not.toContain('action="/setup/activate"');expect(html).not.toContain('Enable FaceTime Audio');
    expect(html).toContain('action="/disconnect"');expect(html).not.toContain('href="facetime-audio:');
    expect((await f.post('/disconnect',{})).status).toBe(200);
    expect(f.services.disconnect).toHaveBeenCalledOnce();
  });
  it('hides opt-in and callback while retaining the existing opt-out', async () => {
    const f=fixture({...ready,callsEnabled:false,outboundAvailable:false,outbound:{enabled:true,timezone:'UTC',quietStart:'22:00',quietEnd:'08:00',dailyCap:3,cooldownSeconds:3600,version:1}});
    const html=await (await f.get()).text();
    expect(html).not.toContain('type="checkbox" name="enabled"');expect(html).not.toContain('action="/setup/callback"');
    expect(html).toContain('Turn off calls from my Kin');expect(html).toContain('name="enabled" value="false"');
  });
});
