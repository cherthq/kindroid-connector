import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { bodyLimit } from 'hono/body-limit';
import QRCode from 'qrcode';
import type { OutboundPolicy, VoiceMode } from '../models.js';
import { ChertError } from '../chert/control.js';
import { ASSETS, ASSET_CACHE } from './assets.js';
import { page, callLink, dialable } from './pages.js';
import { recoveryMessage } from './recovery.js';

export interface WebView {
  step: 'start' | 'signin' | 'kin' | 'pair' | 'ready' | 'disconnecting' | 'disconnected';
  notice?: string;
  setupAvailable?: boolean;
  login?: { url: string; code: string; expiresAt: number };
  projectName?: string;
  line?: string;
  ownerLast4?: string;
  minutesLeft?: number | null;
  callsEnabled?: boolean;
  activationAvailable?: boolean;
  outboundAvailable?: boolean;
  kin?: { id: string; name: string };
  voice?: VoiceMode;
  voiceChoice?: string;
  voiceOptions?: Array<{id:string;label:string;provider:string}>;
  messagingEnabled?: boolean;
  nativeEnabled?: boolean;
  nativePreviewAvailable?: boolean;
  outbound?: OutboundPolicy;
  callbackStatus?: string;
  /** Displayed only by the authenticated pairing screen; never part of a URL. */
  appToken?: string;
  bundleDownloadUrl?: string;
  expiresAt?: number;
  paired?: boolean;
}

export type PolicyInput = Pick<OutboundPolicy, 'enabled' | 'timezone' | 'quietStart' | 'quietEnd'>;
export interface DemoPhoneView {available:boolean;verified:boolean;canCall:boolean;line?:string;phrase?:string;expiresAt?:number;notice?:string;}
export interface WebServices {
  demoPhoneStatus?(sessionId:string):Promise<DemoPhoneView>;
  startDemoPhone?(sessionId:string):Promise<DemoPhoneView>;
  endDemoPhone?(sessionId:string):Promise<DemoPhoneView>;
  status(sessionId?: string): Promise<WebView>;
  startLogin(sessionId: string): Promise<void>;
  pollLogin(sessionId: string): Promise<void>;
  selectKin(sessionId: string, id: string, name: string, voice: VoiceMode): Promise<void>;
  activate(sessionId: string): Promise<void>;
  setVoice(sessionId: string, voice: VoiceMode, choice?:string): Promise<void>;
  setPolicy(sessionId: string, policy: PolicyInput): Promise<void>;
  requestCallback(sessionId: string): Promise<unknown>;
  disconnect(sessionId: string): Promise<void>;
  bundle(sessionId: string): Promise<{ filename: string; bytes: Uint8Array }>;
  voicePreview(sessionId: string): Promise<Uint8Array | {bytes:Uint8Array;contentType:'audio/wav'}>;
}
export interface WebConfig { publicOrigin: string; sessionSecret: string; appRoutes?: Hono }
type Env = { Variables: { sessionId: string; csrf: string; nonce: string } };
const equal = (a: string, b: string): boolean => {
  const left = Buffer.from(a); const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
const vcard = (value: string) => value.replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n').replace(/;/g, '\\;').replace(/,/g, '\\,');
const voice = (value: unknown): value is VoiceMode => value === 'connector' || value === 'native';
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
function validKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).every((key) => keys.includes(key));
}

export function createApp(services: WebServices, config: WebConfig, appRoutes?: Hono): Hono<Env> {
  if (config.sessionSecret.length < 32) throw new Error('session_secret_too_short');
  const configured = new URL(config.publicOrigin);
  if (configured.username || configured.password || configured.pathname !== '/' || configured.search || configured.hash ||
    !['http:', 'https:'].includes(configured.protocol)) throw new Error('invalid_public_origin');
  const origin = configured.origin;
  const secure = configured.protocol === 'https:';
  const cookieName = secure ? '__Host-kindroid_setup' : 'kindroid_setup';
  const sign = (value: string) => createHmac('sha256', config.sessionSecret).update(value).digest('base64url');
  const app = new Hono<Env>();

  app.use('*', async (c, next) => {
    const nonce = randomBytes(18).toString('base64');
    c.set('nonce', nonce);
    await next();
    c.header('Cache-Control', ASSETS.has(new URL(c.req.url).pathname) ? ASSET_CACHE : 'no-store');
    c.header('Content-Security-Policy', `default-src 'none'; img-src 'self'; media-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`);
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (secure) c.header('Strict-Transport-Security', 'max-age=31536000');
  });
  app.get('/health', (c) => c.json({ ok: true }));
  app.get('/assets/:name', (c) => {
    const asset = ASSETS.get(`/assets/${c.req.param('name')}`);
    return asset ? c.body(new Uint8Array(asset.bytes), 200, { 'content-type': asset.contentType }) : c.notFound();
  });
  // App callbacks use their own authentication, with no browser cookie or CSRF dependency.
  const callbacks = appRoutes ?? config.appRoutes;
  if (callbacks) app.route('/', callbacks);

  app.use('*', async (c, next) => {
    const [id, signature, extra] = (getCookie(c, cookieName) ?? '').split('.');
    const valid = Boolean(id && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) &&
      signature && !extra && equal(signature, sign(`session:${id}`)));
    const sessionId = valid ? id! : randomUUID();
    c.set('sessionId', sessionId);
    c.set('csrf', sign(`csrf:${sessionId}`));
    if (c.req.method === 'GET') setCookie(c, cookieName, `${sessionId}.${sign(`session:${sessionId}`)}`, {
      secure, httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 3600,
    });
    if (!['GET', 'HEAD'].includes(c.req.method) && (!valid || c.req.header('origin') !== origin ||
      !equal(c.req.header('x-csrf-token') ?? '', c.get('csrf')))) {
      return c.json({ error: 'Your session expired. Reload this page and try again.' }, 403);
    }
    await next();
  });

  app.get('/', async (c) => {
    const view = { ...await services.status(c.get('sessionId')) };
    view.notice = recoveryMessage(view.notice) ?? view.notice;
    if (view.login) {
      const url = new URL(view.login.url);
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('invalid_login_url');
    }
    if (!dialable(view.line)) view.callsEnabled = false;
    return c.html(page(view, c.get('nonce'), c.get('csrf'), origin));
  });
  app.get('/demo',c=>c.redirect('/#demo',302));
  app.get('/demo/phone/status',async c=>c.json(await services.demoPhoneStatus?.(c.get('sessionId'))??{available:false,verified:false,canCall:false}));
  app.get('/qr.svg', async (c) => {
    const view = await services.status(c.get('sessionId'));
    if (view.step !== 'ready' || !view.callsEnabled || !dialable(view.line)) return c.notFound();
    return c.body(await QRCode.toString(callLink(view.line), { type: 'svg', margin: 3, errorCorrectionLevel: 'M' }), 200, { 'content-type': 'image/svg+xml' });
  });
  app.get('/contact.vcf', async (c) => {
    const view = await services.status(c.get('sessionId'));
    if (view.step !== 'ready' || !view.callsEnabled || !dialable(view.line) || !view.kin) return c.notFound();
    const field = view.line.includes('@') ? 'EMAIL;TYPE=INTERNET' : 'TEL;TYPE=CELL';
    return c.body(`BEGIN:VCARD\r\nVERSION:3.0\r\nFN:${vcard(view.kin.name)}\r\n${field}:${vcard(view.line)}\r\nEND:VCARD\r\n`, 200, {
      'content-type': 'text/vcard; charset=utf-8', 'content-disposition': 'attachment; filename="kin.vcf"',
    });
  });
  app.get('/setup/bundle', async (c) => {
    const view = await services.status(c.get('sessionId'));
    if (!['pair', 'ready'].includes(view.step)) return c.notFound();
    const bundle = await services.bundle(c.get('sessionId'));
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,120}$/.test(bundle.filename)) throw new Error('invalid_bundle_filename');
    return c.body(new Uint8Array(bundle.bytes), 200, {
      'content-type': bundle.filename.endsWith('.zip') ? 'application/zip' : bundle.filename.endsWith('.gz') ? 'application/gzip' : 'application/octet-stream',
      'content-disposition': `attachment; filename="${bundle.filename}"`,
    });
  });
  app.get('/voice-preview', async (c) => {
    const view = await services.status(c.get('sessionId'));
    if (!['pair','ready'].includes(view.step) || (view.voice === 'native' && !view.nativePreviewAvailable)) return c.notFound();
    const sample=await services.voicePreview(c.get('sessionId'));
    return c.body(new Uint8Array(sample instanceof Uint8Array?sample:sample.bytes),200,{'content-type':sample instanceof Uint8Array?'audio/mpeg':sample.contentType});
  });

  app.use('/demo/phone/*',bodyLimit({maxSize:512}));
  app.use('/setup/*', bodyLimit({ maxSize: 8192 }));
  app.use('/disconnect', bodyLimit({ maxSize: 8192 }));
  app.use('*', async (c, next) => {
    if (c.req.method === 'POST' && c.req.header('content-type')?.split(';')[0]?.trim() !== 'application/json') {
      return c.json({ error: 'Send this form from the setup page.' }, 415);
    }
    await next();
  });
  app.post('/demo/phone/start',async c=>{if(!services.startDemoPhone)return c.json({error:'The demo phone line is unavailable.'},503);const input:unknown=await c.req.json();if(!validKeys(input,[])||Object.keys(input).length)return c.json({error:'Invalid request.'},400);return c.json(await services.startDemoPhone(c.get('sessionId')));});
  app.post('/demo/phone/end',async c=>{if(!services.endDemoPhone)return c.json({error:'The demo phone line is unavailable.'},503);const input:unknown=await c.req.json();if(!validKeys(input,[])||Object.keys(input).length)return c.json({error:'Invalid request.'},400);return c.json(await services.endDemoPhone(c.get('sessionId')));});
  app.post('/setup/start', async (c) => { await services.startLogin(c.get('sessionId')); return c.json({ ok: true }); });
  app.post('/setup/poll', async (c) => { await services.pollLogin(c.get('sessionId')); return c.json({ ok: true }); });
  app.post('/setup/kin', async (c) => {
    const input: unknown = await c.req.json();
    if (!validKeys(input, ['kinId', 'kinName', 'voice']) || typeof input.kinId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(input.kinId) || typeof input.kinName !== 'string' || !input.kinName.trim() ||
      input.kinName.length > 80 || /[\u0000-\u001f\u007f]/.test(input.kinName) || !voice(input.voice)) {
      return c.json({ error: 'Enter the selected Kin ID, its name, and a call voice.' }, 400);
    }
    await services.selectKin(c.get('sessionId'), input.kinId, input.kinName.trim(), input.voice);
    return c.json({ ok: true });
  });
  app.post('/setup/activate', async (c) => { await services.activate(c.get('sessionId')); return c.json({ ok: true }); });
  app.post('/setup/voice', async (c) => {
    const input: unknown = await c.req.json();
    if (!validKeys(input, ['voice','voiceChoice']) || !voice(input.voice) || (input.voiceChoice!==undefined&&(typeof input.voiceChoice!=='string'||input.voiceChoice.length>80))) return c.json({ error: 'Choose a call voice.' }, 400);
    await services.setVoice(c.get('sessionId'), input.voice,input.voiceChoice as string|undefined); return c.json({ ok: true });
  });
  app.post('/setup/policy', async (c) => {
    const input: unknown = await c.req.json();
    if (!validKeys(input, ['enabled', 'timezone', 'quietStart', 'quietEnd']) || typeof input.enabled !== 'boolean' ||
      typeof input.timezone !== 'string' || input.timezone.length > 80 || typeof input.quietStart !== 'string' ||
      typeof input.quietEnd !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.quietStart) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.quietEnd)) {
      return c.json({ error: 'Choose a time zone and valid quiet hours.' }, 400);
    }
    try { new Intl.DateTimeFormat('en', { timeZone: input.timezone }).format(); }
    catch { return c.json({ error: 'Enter a valid time zone, such as America/New_York.' }, 400); }
    await services.setPolicy(c.get('sessionId'), { enabled: input.enabled, timezone: input.timezone, quietStart: input.quietStart, quietEnd: input.quietEnd });
    return c.json({ ok: true });
  });
  app.post('/setup/callback', async (c) => { await services.requestCallback(c.get('sessionId')); return c.json({ ok: true }); });
  app.post('/disconnect', async (c) => { await services.disconnect(c.get('sessionId')); return c.json({ ok: true }); });
  app.onError((error, c) => {
    const code = error instanceof ChertError ? error.code : error.message;
    const message = recoveryMessage(code) ?? (error instanceof ChertError && error.kind === 'unauthorized'
      ? 'Your Chert access ended. Connect Chert again.' : 'This step could not finish. Try again or reconnect Chert.');
    return c.json({ error: message }, 400);
  });
  return app;
}
