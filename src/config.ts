import { z } from 'zod';
const origin=z.string().url().refine(v=>{const u=new URL(v);return !u.username&&!u.password&&!u.search&&!u.hash&&u.pathname==='/'&&(u.protocol==='https:'||(u.protocol==='http:'&&['localhost','127.0.0.1'].includes(u.hostname)));});
const schema=z.object({
 PORT:z.coerce.number().int().min(1).max(65535).default(8080),
 PUBLIC_ORIGIN:origin, CHERT_ORIGIN:origin.default('https://app.chert.dev'),
 CHERT_RELAY_ORIGIN:origin.default('https://connector-relay-production.up.railway.app'),
 CHERT_KINDROID_CLIENT_SECRET:z.string().min(32), DATABASE_URL:z.string().min(1),
 SEAL_KEY:z.string().refine(v=>Buffer.from(v,'base64').length===32),
 LIVEKIT_URL:z.string().url().refine(v=>/^wss:\/\/[^/?#@]+\/?$/.test(v)),
 LIVEKIT_API_KEY:z.string().min(1),LIVEKIT_API_SECRET:z.string().min(1),OPENAI_API_KEY:z.string().min(1),
 SETUP_ENABLED:z.enum(['true','false']).default('false'),
 MESSAGING_ENABLED:z.enum(['true','false']).default('false'),
 DEMO_ENABLED:z.enum(['true','false']).default('false'),
 DEMO_PHONE_ENABLED:z.enum(['true','false']).default('false'),
 DEMO_BINDING_ID:z.string().uuid().optional(),
 KINDROID_DEMO_API_KEY:z.string().regex(/^kn_[A-Za-z0-9-]+$/).optional(),
 KINDROID_DEMO_KIN_ID:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
 ELEVENLABS_API_KEY:z.string().min(1).optional(),
 ELEVENLABS_MODEL:z.string().default('eleven_flash_v2_5'),
 CALLS_ENABLED:z.enum(['true','false']).default('false'),OUTBOUND_ENABLED:z.enum(['true','false']).default('false'),
 MAX_CALL_SECONDS:z.coerce.number().int().min(30).max(1800).default(300),
 PILOT_PROJECT_IDS:z.string().default(''),
 VOICE_STT_STREAMING:z.enum(['true','false']).default('false'),
 VOICE_ENDPOINT_DELAY_MS:z.coerce.number().int().min(550).max(3000).default(1200),
 VOICE_TURN_SETTLE_MS:z.coerce.number().int().min(0).max(1000).default(350),
 VOICE_STT_MODEL:z.string().default('gpt-4o-mini-transcribe'),VOICE_TTS_MODEL:z.string().default('gpt-4o-mini-tts'),VOICE_TTS_VOICE:z.string().default('coral'),
});
export type Config=z.infer<typeof schema>;
export function readConfig(env:NodeJS.ProcessEnv=process.env):Config {
 const parsed=schema.safeParse(env);if(!parsed.success)throw new Error('invalid_configuration:'+parsed.error.issues.map(i=>i.path.join('.')).join(','));return parsed.data;
}
