import { callsAllowed } from "./access.js";
import type { Config } from "./config.js";
import type { Store } from "./store.js";
import { Serial } from "./store.js";
import { Sealer, fieldAad } from "./seal.js";
import { ChertControl } from "./chert/control.js";
import { RelayConnection, type RelayState } from "./chert/relay.js";
import { TurnService } from "./kindroid/turns.js";
import { LiveKitVoice } from "./voice/session.js";
import { appBundle } from "./bundle.js";
import { randomUUID } from "node:crypto";
import { bodyLimit } from "hono/body-limit";

import { LiveKitRooms } from "./media/rooms.js";
import { SetupService } from "./setup.js";
import { Calls } from "./calls.js";
import { createApp } from "./web/app.js";
import type { Logger } from "./log.js";
import type { Binding, Setup } from "./models.js";

/**
 * Whether a relay state ends the binding's calls. Losing the line ends them. A reconnect does not:
 * the per-call poll still sees Chert's terminal state and the call expiry, so a socket blip
 * must not hang up a live paid call.
 */
export function relayStateEndsCalls(state: RelayState): boolean {
  return state !== "active" && state !== "connecting";
}

export function createService(config: Config, store: Store, log: Logger) {
  const seal = new Sealer(
    new Map([[1, Buffer.from(config.SEAL_KEY, "base64")]]),
  );
  const control = new ChertControl(
    config.CHERT_ORIGIN,
    undefined,
    config.CHERT_KINDROID_CLIENT_SECRET,
  );
  const turns = new TurnService({store,seal});
  const rooms=new LiveKitRooms({url:config.LIVEKIT_URL,apiKey:config.LIVEKIT_API_KEY,apiSecret:config.LIVEKIT_API_SECRET});
  const voice=new LiveKitVoice({openaiApiKey:config.OPENAI_API_KEY,sttModel:config.VOICE_STT_MODEL,ttsModel:config.VOICE_TTS_MODEL,ttsVoice:config.VOICE_TTS_VOICE,thinkingCueMs:0},log);
  const pilotProjects = new Set(config.PILOT_PROJECT_IDS.split(",").map(s=>s.trim()).filter(Boolean));
  const canCall = (b:Binding) => callsAllowed(config.CALLS_ENABLED === "true",pilotProjects,b.projectId);
  const holders = new Map<string, RelayConnection>();
  const serial = new Serial();
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const setup: SetupService = new SetupService(
    store,
    control,
    seal,
    {
      changed: () => sync(),
      callback: id => calls.requestCallback(id),
      disconnect: async (id) => {
        holders.get(id)?.stop();
        holders.delete(id);
        await calls.disconnect(id);
        await setup.finishDisconnect(id);
      },
    },
    config.CALLS_ENABLED === "true",
    pilotProjects,
    config.PUBLIC_ORIGIN,
    config.SETUP_ENABLED === "true",
    config.OUTBOUND_ENABLED === "true",
  );
  const calls: Calls=new Calls(store,setup,seal,rooms,voice,turns,{enabled:config.CALLS_ENABLED==='true',pilotProjects,outboundEnabled:config.OUTBOUND_ENABLED==='true',maxSeconds:config.MAX_CALL_SECONDS},log);
  const appRoutes=turns.appRoutes();
  appRoutes.post('/v1/callbacks',bodyLimit({maxSize:4096}),async c=>{
    if(c.req.header('origin'))return c.json({error:'browser_origin_not_allowed'},403);
    try{
      const b=await turns.authenticate(c.req.header('authorization'));
      const input=await c.req.json();
      if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).sort().join()!=='appInstanceId,bindingId,generation,requestId'||
        input.bindingId!==b.id||input.appInstanceId!==b.pairing?.appInstanceId||input.generation!==b.pairingGeneration||
        typeof input.requestId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.requestId))return c.json({error:'invalid_callback'},400);
      return c.json(await calls.requestCallback(b.id,input.requestId),202);
    }catch{return c.json({error:'callback_unavailable'},409);}
  });
  let preview:Buffer|undefined;let previewPending:Promise<Buffer>|undefined;
  const app=createApp({
   status:id=>setup.status(id),startLogin:id=>setup.startLogin(id),pollLogin:id=>setup.pollLogin(id),
   selectKin:(id,kin,name,mode)=>setup.selectKin(id,kin,name,mode),activate:id=>setup.activate(id),setVoice:(id,mode)=>setup.setVoice(id,mode),
   setPolicy:(id,p)=>setup.setPolicy(id,p),requestCallback:id=>setup.requestCallback(id),disconnect:id=>setup.disconnect(id),
   bundle:async id=>appBundle(await setup.bindingForSession(id),config.PUBLIC_ORIGIN),
   voicePreview:async id=>{
    const b=await setup.bindingForSession(id);if(b.voice!=='connector')throw new Error('native_preview_unavailable');
    if(preview)return preview;
    previewPending??=(async()=>{const r=await fetch('https://api.openai.com/v1/audio/speech',{method:'POST',headers:{Authorization:`Bearer ${config.OPENAI_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({model:config.VOICE_TTS_MODEL,voice:config.VOICE_TTS_VOICE,input:'This is the connector voice you will hear on your Chert call.',response_format:'mp3'}),signal:AbortSignal.timeout(20_000)});if(!r.ok)throw new Error('preview_unavailable');const data=Buffer.from(await r.arrayBuffer());if(data.length>4*1024*1024)throw new Error('preview_unavailable');preview=data;return data;})().finally(()=>{previewPending=undefined;});
    return previewPending;
   },
  },{publicOrigin:config.PUBLIC_ORIGIN,sessionSecret:seal.signingKey().toString('base64url'),appRoutes});
  app.get("/ready", (c) => c.json({ ready: running }, running ? 200 : 503));
  async function sync() {
    await serial.run("sync", async () => {
      const bindings = await store.list<Binding>("bindings");
      for (const [id, holder] of holders) {
        if (
          !running ||
          !bindings.some((b) => b.id === id && b.status === "ready" && canCall(b))
        ) {
          holder.stop();
          holders.delete(id);
        }
      }
      if (!running || config.CALLS_ENABLED !== "true") return;
      for (const b of bindings) {
        if (
          !canCall(b) ||
          b.status !== "ready" ||
          !b.scope ||
          !b.connection ||
          holders.has(b.id)
        )
          continue;
        const holder = new RelayConnection({
          origin: config.CHERT_RELAY_ORIGIN,
          credential: seal.open(b.connection, fieldAad(b.id, "connection")),
          scope: b.scope,
          handler: calls.handler(b.id),
          log,
          bindingId: b.id,
        });
        holder.on("line_taken", () => {
          void (async () => {
            await store.mutate<Binding>("bindings", b.id, (current) =>
              current.status === "ready"
                ? { ...current, status: "paused", reason: "line_unavailable" }
                : current,
            );
            await calls.disconnect(b.id);
          })().catch(() =>
            log.error("binding_pause_failed", { binding_id: b.id }),
          );
        });
        holder.on("state", (state: RelayState) => {
          if (relayStateEndsCalls(state))
            void calls
              .disconnect(b.id)
              .catch(() =>
                log.error("call_cleanup_failed", { binding_id: b.id }),
              );
        });
        holders.set(b.id, holder);
        holder.start();
      }
    });
  }
  async function tick() {
    if (!running) return;
    try {
      await calls.retryCleanup();
      for (const b of await store.list<Binding>("bindings"))
        if (b.status === "disconnecting") await setup.finishDisconnect(b.id);
      // Setup credentials have bounded retention even when onboarding is abandoned.
      for (const s of await store.list<Setup>("setups"))
        if (s.expiresAt < Date.now()) await store.delete("setups", s.id);
      await sync();
    } catch {
      log.error("maintenance_failed");
    }
    if (running) {
      timer = setTimeout(() => void tick(), 5000);
      timer.unref();
    }
  }
  let stopPromise:Promise<void>|undefined;
  const service = {
    app,
    setup,
    calls,
    async start() {
      await turns.recover();
      await calls.recover();
      if(config.CALLS_ENABLED === "true" && pilotProjects.size) await voice.prewarm();
      running = true;
      await sync();
      void tick();
    },
    stop():Promise<void> {
      return stopPromise??=(async()=>{
      running = false;
      clearTimeout(timer);
      for (const h of holders.values()) h.stop();
      holders.clear();
      try {
        await calls.stop();
      } finally {
        try { await turns.close(); await voice.close(); } finally { await store.close(); }
      }
      })();
    },
  };
  store.onLoss?.(() => {
    void service.stop().catch(() => log.error("database_lease_lost"));
  });
  return service;
}
