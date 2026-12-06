import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { Calls, type CallsConfig } from '../src/calls.js';
import { MemoryStore } from '../src/store.js';
import { Sealer, fieldAad } from '../src/seal.js';
import { silentLogger } from '../src/log.js';
import { identities, LiveKitRooms, type PreparedRoom } from '../src/media/rooms.js';
import {RoomServiceClient} from 'livekit-server-sdk';
import type { Binding, CallRecord } from '../src/models.js';
import type { SetupService } from '../src/setup.js';
import type { Incoming, Cancel, Lifecycle } from '../src/chert/protocol.js';
import { ChertError } from '../src/chert/control.js';
import type { VoiceCallSpec } from '../src/voice/session.js';
import { TurnService } from '../src/kindroid/turns.js';
import { DirectDemoTransport } from '../src/kindroid/direct-demo.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 100; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('condition_not_reached');
}
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function fixture(realTurns = false, realMedia = false) {
  const store = new MemoryStore();
  const seal = new Sealer(new Map([[1, Buffer.alloc(32, 7)]]));
  const bindingId = randomUUID(); const owner = '+15555550101';
  const binding: Binding = {
    id: bindingId, projectId: randomUUID(), projectName: 'Test project', lineId: randomUUID(),
    grant: 'sealed-grant', phone: seal.seal(owner, fieldAad(bindingId, 'phone')),
    line: seal.seal('+15555550999', fieldAad(bindingId, 'line')), ownerDigest: seal.digest(owner, 'owner'),
    voice: 'connector', kinId: 'test-kin', kinName: 'Test Kin', status: 'ready', updatedAt: Date.now(), pairingGeneration: 1,
    pairing: { appToken: 'sealed-token', tokenDigest: 'digest', privateKey: 'sealed-key', publicKey: 'public-key',
      expiresAt: Date.now() + 60_000, appInstanceId: randomUUID(), webhook: 'sealed-webhook' },
    scope: { project_id: '', line_id: '', binding_id: randomUUID(), binding_epoch: 1, instance_id: randomUUID(), connection_generation: 1, session_mode: 'byor' },
  };
  binding.scope!.project_id = binding.projectId; binding.scope!.line_id = binding.lineId;
  const appToken = 'synthetic-app-token-for-call-integration';
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  binding.pairing!.appToken = seal.seal(appToken, fieldAad(bindingId, 'appToken'));
  binding.pairing!.tokenDigest = seal.digest(appToken, 'app-token');
  binding.pairing!.privateKey = seal.seal(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), fieldAad(bindingId, 'privateKey'));
  binding.pairing!.publicKey = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  binding.pairing!.webhook = seal.seal('https://in.kinusercontent.com/test-call-app', fieldAad(bindingId, 'webhook'));
  await store.put('bindings', binding);
  const remoteCallId = randomUUID();
  const control = {
    lines: vi.fn(async () => [{ id: binding.lineId, status: 'available', supports_audio: true, current_call_id: null as string | null }]),
    allowance: vi.fn(async () => ({ shared: true, minutes_left: 5 })),
    callReadiness: vi.fn(async (): Promise<'waiting' | 'ready' | 'terminal'> => 'waiting'),
    policy: vi.fn(async () => ({ enabled: true })),
    callback: vi.fn(async (_token: string, _input: unknown): Promise<{ status: string; call_id?: string; reason?: string }> => ({ status: 'dialing', call_id: remoteCallId })),
    callbackStatus: vi.fn(async (_token: string, _requestId: string): Promise<{ status: string; call_id?: string }> => ({ status: 'pending' })),
  };
  const setup = { control, token: vi.fn(async () => 'scoped-token'), cleanupCall: vi.fn(async (_bindingId: string, _callId: string) => ({ terminal: true })) };
  const actualRooms=realMedia?new LiveKitRooms({url:'wss://room.example.test',apiKey:'synthetic-api-key',apiSecret:'synthetic-test-secret-that-never-leaves-tests'}):undefined;
  const roomFor = (id: string,expiresAt=Date.now()+180_000): PreparedRoom => ({ ...identities(id), livekitUrl: 'wss://room.example.test', participantToken: 'bridge-token', agentToken: 'agent-token', agentIdentity: 'agent',expiresAt:Math.floor(expiresAt) });
  const rooms = { create: vi.fn(async (input: { callId: string; expiresAt: number; serverNow?: () => number }) => actualRooms?actualRooms.create(input):roomFor(input.callId,input.expiresAt)), delete: vi.fn(async (name: string) => {await actualRooms?.delete(name);}) };
  const end = deferred<string>();
  const handle = { joined: Promise.resolve(), ended: end.promise, greet: vi.fn(), notice: vi.fn(), bridgeSeen: () => true, metrics: () => ({}), end: vi.fn(async (reason: string) => { end.resolve(reason); }) };
  const voice = { prewarm: vi.fn(async () => {}), start: vi.fn((_spec: VoiceCallSpec) => handle) };
  const turns = { stream: vi.fn(async function* (_binding: string, _call: string, _text: string, _voice: string, _signal?: AbortSignal) { yield { type: 'phrase' as const, text: 'A reply.' }; }), cancelCall: vi.fn(async (_id: string) => {}) };
  const appDeliveries: Array<Record<string, unknown>> = [];
  const actualTurns = realTurns ? new TurnService({ store, seal, fetch: async (_url, init) => {
    const envelope = JSON.parse(String(init?.body));
    const payload = JSON.parse(Buffer.from(envelope.payload, 'base64url').toString()) as Record<string, unknown>;
    appDeliveries.push(payload);
    const identity = { bindingId: payload.bindingId, callId: payload.callId, generation: payload.generation, kinId: payload.kinId, appInstanceId: payload.appInstanceId };
    const claim = await actualTurns!.claim(`Bearer ${appToken}`, payload.turnId as string, identity);
    expect(claim.execute).toBe(true);
    await actualTurns!.event(`Bearer ${appToken}`, payload.turnId as string, { ...identity, sequence: 0, type: 'phrase', text: 'Integrated Kin reply.' });
    await actualTurns!.event(`Bearer ${appToken}`, payload.turnId as string, { ...identity, sequence: 1, type: 'complete' });
    return new Response(null, { status: 202 });
  } }) : undefined;
  const config: CallsConfig = { enabled: true, pilotProjects: new Set([binding.projectId]), outboundEnabled: true, maxSeconds: 180, observeGraceMs: 100 };
  const calls = new Calls(store, setup as unknown as SetupService, seal, rooms, voice, actualTurns ?? turns as unknown as TurnService, config, silentLogger);
  cleanups.push(async () => { await calls.stop(); await actualTurns?.close(); });
  function offer(): Incoming {
    const now = Date.now(); return { ...binding.scope!, v: 1, message_id: randomUUID(), type: 'call.incoming', call_id: randomUUID(), request_id: randomUUID(),
      integration_revision_id: randomUUID(), from: { type: 'phone_number', value: owner }, created_at: now, sent_at: now,
      deadline_at: now + 10_000, prepare_deadline_at: now + 9000, remaining_ms: 10_000,
      resource_expires_at: now + 180_000, media: { audio: true, video: false } };
  }
  const cancel = (f: Incoming): Cancel => ({ ...binding.scope!, v: 1, message_id: randomUUID(), type: 'call.cancel', call_id: f.call_id, request_id: f.request_id, call_version: 1, terminal: true, reason: 'caller_cancelled' });
  const record = (id: string) => store.get<CallRecord>('calls', id);
  return { store, seal, binding, owner, remoteCallId, control, setup, roomFor, rooms, handle, voice, turns, actualTurns, appDeliveries, config, calls, offer, cancel, record };
}

describe('separate shared-demo call admission',()=>{
 async function guestFixture(realMedia=false){
  const f=await fixture(false,realMedia);const expiresAt=Date.now()+90_000;
  await f.store.mutate<Binding>('bindings',f.binding.id,b=>({...b,kind:'shared-demo',pairing:undefined,phone:'',ownerDigest:''}));
  const authorize=vi.fn(async(_binding:Binding,_incoming:Incoming)=>({expiresAt}));
  const authorizeActive=vi.fn(async(_binding:Binding,_callId:string)=>({expiresAt}));
  f.config.demo={bindingId:f.binding.id,authorize,authorizeActive};
  const offer=f.offer();offer.from={type:'phone_number',value:'+15555550202'};
  return {...f,authorize,authorizeActive,expiresAt,incoming:offer};
 }
 it.each(['guest','customer'])('bounds %s acceptance and replay by the actual signed LiveKit JWT expiry',async kind=>{
  const now=Math.floor(Date.now()/1000)*1000+789;const wall=vi.spyOn(Date,'now').mockReturnValue(now);
  // Mock only the external room-service RPC. Both adapters, grant generation,
  // JWT signing, and the production Calls acceptance path remain real.
  const create=vi.spyOn(RoomServiceClient.prototype,'createRoom').mockResolvedValue({} as Awaited<ReturnType<RoomServiceClient['createRoom']>>);
  const remove=vi.spyOn(RoomServiceClient.prototype,'deleteRoom').mockResolvedValue(undefined);
  let f:Awaited<ReturnType<typeof fixture>>|undefined;
  try{
   f=kind==='guest'?await guestFixture(true):await fixture(false,true);
   const offer=f.offer();const decision=await f.calls.incoming(f.binding.id,offer);expect(decision.action).toBe('accept');if(decision.action!=='accept')throw new Error('unexpected_decline');
   const prepared=await f.rooms.create.mock.results[0]!.value;
   const claims=(jwt:string)=>JSON.parse(Buffer.from(jwt.split('.')[1]!,'base64url').toString()) as {exp:number;sub:string};
   const bridgeLimit=claims(decision.participant_token!).exp*1000,agentLimit=claims(prepared.agentToken).exp*1000;
   expect(bridgeLimit%1000).toBe(0);expect(claims(decision.participant_token!).sub).toBe(prepared.bridgeIdentity);
   expect(f.rooms.create.mock.calls[0]![0].expiresAt%1000).not.toBe(0);
   expect(prepared.expiresAt).toBe(Math.min(bridgeLimit,agentLimit));
   expect(decision.session_expires_at).toBeLessThanOrEqual(bridgeLimit);expect(decision.session_expires_at).toBeLessThanOrEqual(agentLimit);
   expect(decision.session_expires_at).toBeLessThanOrEqual(offer.resource_expires_at);
   if(kind==='guest')expect(decision.session_expires_at).toBeLessThanOrEqual(now+90_000);
   expect((await f.record(offer.call_id))!.expiresAt).toBeLessThanOrEqual(bridgeLimit);
   const replay=await f.calls.incoming(f.binding.id,{...offer,message_id:randomUUID(),connection_generation:2});expect(replay.action).toBe('accept');if(replay.action!=='accept')throw new Error('replay_declined');
   expect(replay.session_expires_at).toBe(decision.session_expires_at);expect(replay.participant_token).toBe(decision.participant_token);expect(create).toHaveBeenCalledOnce();
  }finally{await f?.calls.stop();create.mockRestore();remove.mockRestore();wall.mockRestore();}
 });
 it('does not accept a media grant that expires during the final guest authorization await',async()=>{
  const now=Date.now();let elapsed=0;const wall=vi.spyOn(Date,'now').mockImplementation(()=>now+elapsed);const mono=vi.spyOn(performance,'now').mockImplementation(()=>elapsed);
  let f:Awaited<ReturnType<typeof guestFixture>>|undefined;
  try{
   f=await guestFixture();const current=f;f.rooms.create.mockImplementation(async input=>({...current.roomFor(input.callId),expiresAt:now+1000}));
   f.authorize.mockImplementationOnce(async()=>({expiresAt:current.expiresAt})).mockImplementationOnce(async()=>{elapsed=2000;return {expiresAt:current.expiresAt};});
   const decision=await f.calls.incoming(f.binding.id,f.incoming);expect(decision.action).toBe('decline');expect(f.rooms.delete).toHaveBeenCalledOnce();expect((await f.record(f.incoming.call_id))?.terminal).toBe(true);
  }finally{await f?.calls.stop();wall.mockRestore();mono.mockRestore();}
 });
 it('admits only a backend-authorized guest without requiring private-app pairing or an owner phone',async()=>{
  const f=await guestFixture();expect((await f.calls.incoming(f.binding.id,f.incoming)).action).toBe('accept');
  expect(f.authorize).toHaveBeenCalledTimes(2);expect(f.authorize.mock.calls[0]![1]).toEqual(f.incoming);
  const row=await f.record(f.incoming.call_id);expect(row!.expiresAt).toBeLessThanOrEqual(f.expiresAt);
  expect(f.control.lines).toHaveBeenCalledOnce();expect(f.control.allowance).not.toHaveBeenCalled();expect(f.voice.start).toHaveBeenCalledOnce();
  expect((await f.store.get<Binding>('bindings',f.binding.id))?.pairing).toBeUndefined();
 });
 it.each([
  {minutes:10,guestMs:600_000,resourceMs:300_000,expected:300_000},
  {minutes:3,guestMs:600_000,resourceMs:180_000,expected:180_000},
  {minutes:10,guestMs:150_000,resourceMs:300_000,expected:150_000},
 ])('allows longer demo calls within funding and authorized leases: $expected ms',async({minutes,guestMs,resourceMs,expected})=>{
  const now=Date.now();const wall=vi.spyOn(Date,'now').mockReturnValue(now);
  try{const f=await guestFixture();f.config.maxSeconds=null;f.authorize.mockResolvedValue({expiresAt:now+guestMs});f.authorizeActive.mockResolvedValue({expiresAt:now+guestMs});f.control.allowance.mockResolvedValue({shared:true,minutes_left:minutes});f.incoming.resource_expires_at=now+resourceMs;
   const decision=await f.calls.incoming(f.binding.id,f.incoming);expect(decision.action).toBe('accept');if(decision.action!=='accept')throw new Error('declined');
   expect(decision.session_expires_at).toBeGreaterThan(now+120_000);expect(decision.session_expires_at).toBeLessThanOrEqual(now+expected);expect(decision.session_expires_at).toBeGreaterThan(now+expected-1000);
   expect((await f.record(f.incoming.call_id))!.expiresAt).toBeLessThanOrEqual(now+expected);expect(f.voice.start.mock.calls[0]![0].greeting).toBe('');
  }finally{wall.mockRestore();}
 });
 it('continues beyond two minutes and ends at the actual funded lease',async()=>{
  vi.useFakeTimers();let f:Awaited<ReturnType<typeof guestFixture>>|undefined;
  try{const now=Date.now();f=await guestFixture();f.config.maxSeconds=null;f.authorize.mockResolvedValue({expiresAt:now+300_000});f.authorizeActive.mockResolvedValue({expiresAt:now+300_000});f.incoming.resource_expires_at=now+300_000;f.control.callReadiness.mockResolvedValue('ready');
   expect((await f.calls.incoming(f.binding.id,f.incoming)).action).toBe('accept');await vi.advanceTimersByTimeAsync(125_000);
   expect((await f.record(f.incoming.call_id))!.state).toBe('active');expect(f.handle.end).not.toHaveBeenCalled();
   await vi.advanceTimersByTimeAsync(176_000);expect((await f.record(f.incoming.call_id))!.terminal).toBe(true);expect((await f.record(f.incoming.call_id))!.reason).toBe('limit_or_revocation');expect(f.handle.end).toHaveBeenCalledOnce();
  }finally{await f?.calls.stop();vi.useRealTimers();}
 });
 it('keeps a demo call alive against its owned funding reservation even when display allowance is zero',async()=>{
  const f=await guestFixture();f.config.maxSeconds=null;f.authorize.mockResolvedValue({expiresAt:Date.now()+300_000});f.authorizeActive.mockResolvedValue({expiresAt:Date.now()+300_000});f.incoming.resource_expires_at=Date.now()+300_000;f.control.allowance.mockResolvedValue({shared:true,minutes_left:0});
  expect((await f.calls.incoming(f.binding.id,f.incoming)).action).toBe('accept');await until(()=>f.authorizeActive.mock.calls.length>0);await new Promise(r=>setImmediate(r));
  expect(f.control.allowance).not.toHaveBeenCalled();expect((await f.record(f.incoming.call_id))!.terminal).toBe(false);
 });
 it.each([
  {skew:0,guestMs:3000,targetMs:90_000},
  {skew:4000,guestMs:10_000,targetMs:90_000},
  {skew:-4000,guestMs:10_000,targetMs:90_000},
  {skew:4000,guestMs:60_000,targetMs:12_000},
 ])('keeps the wire acceptance and room lease inside both backend deadlines with clock skew $skew and target $targetMs',async({skew,guestMs,targetMs})=>{
  const localNow=Date.now();const wall=vi.spyOn(Date,'now').mockReturnValue(localNow);
  try{
   const f=await guestFixture();const serverNow=localNow+skew,guestExpiry=serverNow+guestMs;
   f.authorize.mockResolvedValue({expiresAt:guestExpiry});f.authorizeActive.mockResolvedValue({expiresAt:guestExpiry});
   Object.assign(f.incoming,{created_at:serverNow,sent_at:serverNow,deadline_at:serverNow+10_000,prepare_deadline_at:serverNow+9000,remaining_ms:10_000,resource_expires_at:serverNow+targetMs});
   const decision=await f.calls.incoming(f.binding.id,f.incoming);
   expect(decision.action).toBe('accept');
   // Inspect the serialized relay decision, not only CallRecord.expiresAt. The
   // backend rejects an excessive lease even when the connector's local row is clipped.
   const wire=JSON.parse(JSON.stringify(decision)) as {session_expires_at:number};
   expect(Number.isSafeInteger(wire.session_expires_at)).toBe(true);
   expect(wire.session_expires_at).toBeGreaterThan(serverNow);
   expect(wire.session_expires_at).toBeLessThanOrEqual(guestExpiry);
   expect(wire.session_expires_at).toBeLessThanOrEqual(f.incoming.resource_expires_at);
   const roomExpiry=f.rooms.create.mock.calls[0]![0].expiresAt;
   expect(roomExpiry).toBeLessThanOrEqual(guestExpiry);expect(roomExpiry).toBeLessThanOrEqual(f.incoming.resource_expires_at);
   expect(wire.session_expires_at).toBe(Math.floor(roomExpiry));
   const replay=await f.calls.incoming(f.binding.id,{...f.incoming,message_id:randomUUID()});
   expect(replay.action).toBe('accept');if(replay.action!=='accept')throw new Error('replay_declined');expect(replay.session_expires_at).toBe(wire.session_expires_at);expect(f.rooms.create).toHaveBeenCalledOnce();
   await f.calls.end(f.incoming.call_id,'test_complete');
  }finally{wall.mockRestore();}
 });
 it.each(['denied','expired','invalid-expiry','wrong-binding','wrong-kind','video','different-scope'])('rejects %s before media starts',async reason=>{
  const f=await guestFixture();
  if(reason==='denied')f.authorize.mockRejectedValue(new Error('unverified_guest'));
  if(reason==='expired')f.authorize.mockResolvedValue({expiresAt:Date.now()-1});
  if(reason==='invalid-expiry')f.authorize.mockResolvedValue({expiresAt:Infinity});
  if(reason==='wrong-binding')f.config.demo!.bindingId=randomUUID();
  if(reason==='wrong-kind')await f.store.mutate<Binding>('bindings',f.binding.id,b=>({...b,kind:undefined}));
  if(reason==='video')f.incoming.media.video=true;
  if(reason==='different-scope')f.incoming.binding_epoch+=1;
  expect((await f.calls.incoming(f.binding.id,f.incoming)).action).toBe('decline');expect(f.rooms.create).not.toHaveBeenCalled();expect(f.voice.start).not.toHaveBeenCalled();
 });
 it('rechecks guest authorization after media joins and before an accepted-offer replay',async()=>{
  const f=await guestFixture();f.authorize.mockResolvedValueOnce({expiresAt:f.expiresAt}).mockRejectedValue(new Error('guest_revoked'));
  expect((await f.calls.incoming(f.binding.id,f.incoming)).action).toBe('decline');expect(f.rooms.delete).toHaveBeenCalledOnce();
  const g=await guestFixture();expect((await g.calls.incoming(g.binding.id,g.incoming)).action).toBe('accept');g.authorize.mockRejectedValue(new Error('guest_revoked'));
  expect((await g.calls.incoming(g.binding.id,g.incoming)).action).toBe('decline');expect(g.rooms.create).toHaveBeenCalledOnce();
 });
 it('does not bypass the project pilot or accidentally enable demo outbound calls',async()=>{
  const f=await guestFixture();f.config.pilotProjects=new Set();
  expect((await f.calls.incoming(f.binding.id,f.incoming)).action).toBe('decline');expect(f.authorize).not.toHaveBeenCalled();
  await expect(f.calls.requestCallback(f.binding.id)).rejects.toThrow('outbound_disabled');expect(f.control.callback).not.toHaveBeenCalled();
 });
 it('keeps shared bindings out of the normal customer admission path',async()=>{
  const f=await fixture();await f.store.mutate<Binding>('bindings',f.binding.id,b=>({...b,kind:'shared-demo'}));
  expect((await f.calls.incoming(f.binding.id,f.offer())).action).toBe('decline');expect(f.rooms.create).not.toHaveBeenCalled();
 });
 it('ends an already active call when its guest authorization is revoked',async()=>{
  vi.useFakeTimers();try{
   const f=await guestFixture();f.control.callReadiness.mockResolvedValue('ready');
   expect((await f.calls.incoming(f.binding.id,f.incoming)).action).toBe('accept');
   await until(async()=>(await f.record(f.incoming.call_id))?.state==='active');
   expect(f.authorizeActive).toHaveBeenCalledOnce();expect(f.voice.start.mock.calls[0]![0].greeting).toBe('');
   f.authorizeActive.mockRejectedValue(new Error('revoked'));await vi.advanceTimersByTimeAsync(5001);
   await until(async()=>!!(await f.record(f.incoming.call_id))?.terminal);
   expect((await f.record(f.incoming.call_id))?.reason).toBe('guest_revoked');expect(f.setup.cleanupCall).toHaveBeenCalledOnce();expect(f.rooms.delete).toHaveBeenCalledOnce();
  }finally{vi.useRealTimers();}
 });
 it('fails closed when live guest authorization is unavailable',async()=>{
  const f=await guestFixture();f.authorizeActive.mockRejectedValue(new Error('network'));
  await f.calls.incoming(f.binding.id,f.incoming);await until(async()=>!!(await f.record(f.incoming.call_id))?.terminal);
  expect(f.handle.greet).not.toHaveBeenCalled();expect((await f.record(f.incoming.call_id))?.reason).toBe('guest_revoked');
 });
 it.each(['customer','demo'])('keeps %s lifecycle cleanup isolated from the other manager',async manager=>{
  const f=manager==='customer'?await fixture():await guestFixture();const otherId=randomUUID();
  await f.store.put<Binding>('bindings',{...f.binding,id:otherId,kind:manager==='customer'?'shared-demo':undefined});
  const callId=randomUUID();const other:CallRecord={id:callId,bindingId:otherId,requestId:randomUUID(),scope:f.binding.scope!,createdAt:0,expiresAt:0,state:'accepted',terminal:false,roomName:'other-room',callerDigest:'other',direction:'inbound'};await f.store.put('calls',other);
  await f.calls.end(callId,'wrong-manager');await f.calls.retryCleanup();await f.calls.recover();await f.calls.stop();
  expect(await f.record(callId)).toEqual(other);expect(f.setup.cleanupCall).not.toHaveBeenCalled();expect(f.rooms.delete).not.toHaveBeenCalled();
 });
 it('connects an admitted real call record to the fixed-Kin direct transport',async()=>{
  const f=await guestFixture();const fetcher=vi.fn<typeof fetch>(async()=>new Response('Shared Kin answer.'));
  const direct=new DirectDemoTransport({store:f.store,seal:f.seal,bindingId:f.binding.id,kinId:'test-kin',apiKey:'kn_synthetic',fetch:fetcher});cleanups.push(()=>direct.close());await direct.ensureBinding();
  f.turns.stream.mockImplementation(async function*(binding,call,text,_voice,signal){for await(const output of direct.stream(binding,call,text,'connector',signal)){if(output.type==='phrase')yield output;}});f.turns.cancelCall.mockImplementation(call=>direct.cancelCall(call));
  expect((await f.calls.incoming(f.binding.id,f.incoming)).action).toBe('accept');
  const spec=f.voice.start.mock.calls[0]![0];const outputs=[];for await(const output of spec.reply('Spoken demo question',new AbortController().signal))outputs.push(output);
  expect(outputs).toEqual([{type:'phrase',text:'Shared Kin answer.'}]);expect(fetcher).toHaveBeenCalledOnce();
  const call=await f.record(f.incoming.call_id);expect(call?.bindingId).toBe(f.binding.id);expect(call?.kindroidTurnId).toBeUndefined();
  await expect(direct.streamMessage(f.binding.id,randomUUID(),'Overlapping browser message')[Symbol.asyncIterator]().next()).rejects.toThrow('call_in_progress');
  await f.calls.end(f.incoming.call_id,'done');expect((await f.record(f.incoming.call_id))?.terminal).toBe(true);expect(await direct.isReady(f.binding.id)).toBe(true);
 });
});

describe('inbound Kindroid call bridge', () => {

  it.each([-4000,0,4000])('preserves the normal customer relay target deadline with clock skew %i',async skew=>{
    const localNow=Date.now();const wall=vi.spyOn(Date,'now').mockReturnValue(localNow);
    try{
      const f=await fixture();const offer=f.offer(),serverNow=localNow+skew;
      Object.assign(offer,{created_at:serverNow,sent_at:serverNow,deadline_at:serverNow+10_000,prepare_deadline_at:serverNow+9000,remaining_ms:10_000,resource_expires_at:serverNow+180_000});
      const decision=await f.calls.incoming(f.binding.id,offer);expect(decision.action).toBe('accept');if(decision.action!=='accept')throw new Error('customer_declined');
      expect(decision.session_expires_at).toBe(offer.resource_expires_at);expect(f.rooms.create.mock.calls[0]![0].expiresAt).toBe(offer.resource_expires_at);
      await f.calls.end(offer.call_id,'test_complete');
    }finally{wall.mockRestore();}
  });

  it('does not replay an accepted offer after the project leaves the call pilot', async () => {
    const f=await fixture();const offer=f.offer();
    expect((await f.calls.incoming(f.binding.id,offer)).action).toBe('accept');
    f.config.pilotProjects=new Set();
    expect((await f.calls.incoming(f.binding.id,offer)).action).toBe('decline');
    expect(f.rooms.create).toHaveBeenCalledOnce();
  });

  it('rejects a project removed while media is joining', async () => {
    const f=await fixture();const joined=deferred<void>(); f.handle.joined=joined.promise;
    const incoming=f.calls.incoming(f.binding.id,f.offer());
    await until(()=>f.voice.start.mock.calls.length===1);
    f.config.pilotProjects=new Set();joined.resolve();
    expect((await incoming).action).toBe('decline');
    expect(f.rooms.delete).toHaveBeenCalledOnce();
  });

  it.each(['disabled','nonpilot'])('rejects new and repeated outbound requests when %s', async reason => {
    const f=await fixture();const requestId=randomUUID();
    await f.calls.requestCallback(f.binding.id,requestId);
    await until(()=>f.control.callback.mock.calls.length===1);
    if(reason==='disabled')f.config.enabled=false;else f.config.pilotProjects=new Set();
    await expect(f.calls.requestCallback(f.binding.id,requestId)).rejects.toThrow('forbidden');
    await expect(f.calls.requestCallback(f.binding.id,randomUUID())).rejects.toThrow('forbidden');
    expect(f.control.callback).toHaveBeenCalledOnce();
  });

  it('never dials when a project leaves the pilot while outbound media joins', async () => {
    const f=await fixture();const joined=deferred<void>();f.handle.joined=joined.promise;
    const requestId=randomUUID();await f.calls.requestCallback(f.binding.id,requestId);
    await until(()=>f.voice.start.mock.calls.length===1);
    f.config.pilotProjects=new Set();joined.resolve();
    await until(async()=>!!(await f.record(requestId))?.terminal);
    expect(f.control.callback).not.toHaveBeenCalled();
    expect(f.rooms.delete).toHaveBeenCalledOnce();
  });

  it.each(['wrong owner', 'missing owner', 'video', 'wrong scope', 'disabled', 'nonpilot', 'empty pilot', 'no minutes'])('rejects %s before allocating media', async (reason) => {
    const f = await fixture(); const offer = f.offer();
    if (reason === 'nonpilot') f.config.pilotProjects = new Set([randomUUID()]);
    if (reason === 'empty pilot') f.config.pilotProjects = new Set();
    if (reason === 'wrong owner') offer.from = { type: 'phone_number', value: '+15555550102' };
    if (reason === 'missing owner') offer.from = null;
    if (reason === 'video') offer.media.video = true;
    if (reason === 'wrong scope') offer.project_id = randomUUID();
    if (reason === 'disabled') f.config.enabled = false;
    if (reason === 'no minutes') f.control.allowance.mockResolvedValue({ shared: true, minutes_left: 0 });
    expect((await f.calls.incoming(f.binding.id, offer)).action).toBe('decline');
    expect(f.rooms.create).not.toHaveBeenCalled(); expect(f.voice.start).not.toHaveBeenCalled();
  });

  it('prepares once, rebases a replay, and carries voice turns with the same call and abort signal', async () => {
    const f = await fixture(); const offer = f.offer();
    const decision = await f.calls.incoming(f.binding.id, offer);
    expect(decision.action).toBe('accept'); expect(f.handle.greet).not.toHaveBeenCalled();
    const replay = await f.calls.incoming(f.binding.id, { ...offer, connection_generation: 2, message_id: randomUUID() });
    expect(replay.action).toBe('accept'); expect(replay.connection_generation).toBe(2);
    expect(f.rooms.create).toHaveBeenCalledOnce(); expect(f.voice.start).toHaveBeenCalledOnce();
    const abort = new AbortController(); const spec = f.voice.start.mock.calls[0]![0];
    const replies = []; for await (const value of spec.reply('A finalized utterance.', abort.signal)) replies.push(value);
    expect(replies).toEqual([{ type: 'phrase', text: 'A reply.' }]);
    expect(f.turns.stream).toHaveBeenCalledWith(f.binding.id, offer.call_id, 'A finalized utterance.', 'connector', abort.signal);
    await f.calls.end(offer.call_id, 'test_end');
    expect(f.turns.cancelCall).toHaveBeenCalledWith(offer.call_id);
    expect(f.setup.cleanupCall).toHaveBeenCalledWith(f.binding.id, offer.call_id);
    expect(f.rooms.delete).toHaveBeenCalledOnce();
    expect((await f.record(offer.call_id))?.terminal).toBe(true);
  });

  it('greets only after Chert readiness and ignores a foreign lifecycle event', async () => {
    const f = await fixture(); const offer = f.offer(); f.control.callReadiness.mockResolvedValue('ready');
    await f.calls.incoming(f.binding.id, offer); await until(() => f.handle.greet.mock.calls.length === 1);
    const event: Lifecycle = { ...f.binding.scope!, v: 1, type: 'call.lifecycle', message_id: randomUUID(), event_id: randomUUID(), cursor: 1,
      call_version: 1, transition: 'ended', call_id: offer.call_id, request_id: randomUUID() };
    await f.calls.lifecycle(event); expect((await f.record(offer.call_id))?.terminal).toBe(false);
    await f.calls.lifecycle({ ...event, request_id: offer.request_id });
    expect((await f.record(offer.call_id))?.terminal).toBe(true);
    expect(f.handle.greet).toHaveBeenCalledOnce();
  });

  it('persists conversation-free voice measurements once when cleaning up the call', async () => {
    const f = await fixture(); const offer = f.offer();
    const metrics = { turns: 2, interruptions: 1, reply_audio_estimate_p50_ms: 3210, kindroid_p50_ms: 2100 };
    f.handle.metrics = vi.fn(() => metrics);
    await f.calls.incoming(f.binding.id, offer);
    await f.calls.end(offer.call_id, 'test_end');
    await f.calls.end(offer.call_id, 'duplicate_terminal');
    expect((await f.record(offer.call_id))?.metrics).toEqual(metrics);
    expect(f.handle.metrics).toHaveBeenCalledOnce();
    expect(f.setup.cleanupCall).toHaveBeenCalledOnce();
    expect(f.rooms.delete).toHaveBeenCalledOnce();
  });

  it('cancels preparation and cleans a room that arrives after cancellation', async () => {
    const f = await fixture(); const offer = f.offer(); const room = deferred<PreparedRoom>();
    f.rooms.create.mockImplementation(() => room.promise);
    const acceptance = f.calls.incoming(f.binding.id, offer);
    await until(() => f.rooms.create.mock.calls.length === 1);
    await f.calls.cancel(f.cancel(offer)); room.resolve(f.roomFor(offer.call_id));
    expect((await acceptance).action).toBe('decline');
    expect(f.voice.start).not.toHaveBeenCalled();
    expect((await f.record(offer.call_id))?.terminal).toBe(true);
    expect(f.rooms.delete).toHaveBeenLastCalledWith(identities(offer.call_id).roomName);
  });

  it('rejects acceptance if pairing is revoked while the voice joins', async () => {
    const f = await fixture(); const offer = f.offer(); const joined = deferred<void>(); f.handle.joined = joined.promise;
    const acceptance = f.calls.incoming(f.binding.id, offer);
    await until(() => f.voice.start.mock.calls.length === 1);
    await f.store.mutate<Binding>('bindings', f.binding.id, (b) => ({ ...b, status: 'disconnecting', pairingGeneration: b.pairingGeneration + 1 }));
    joined.resolve(); expect((await acceptance).action).toBe('decline');
    expect(f.handle.greet).not.toHaveBeenCalled(); expect((await f.record(offer.call_id))?.terminal).toBe(true);
  });
});

describe('outbound Kindroid callbacks', () => {
  it('does not submit an outbound token that expired while the voice agent joined',async()=>{
    const now=Date.now();let elapsed=0;const wall=vi.spyOn(Date,'now').mockImplementation(()=>now+elapsed);let f:Awaited<ReturnType<typeof fixture>>|undefined;
    try{
      f=await fixture();const current=f,joined=deferred<void>();f.handle.joined=joined.promise;f.rooms.create.mockImplementation(async input=>({...current.roomFor(input.callId),expiresAt:now+1000}));
      const requestId=randomUUID();await f.calls.requestCallback(f.binding.id,requestId);await until(()=>current.voice.start.mock.calls.length===1);elapsed=2000;joined.resolve();
      await until(async()=>!!(await current.record(requestId))?.terminal);expect(f.control.callback).not.toHaveBeenCalled();expect(f.rooms.delete).toHaveBeenCalledOnce();
    }finally{await f?.calls.stop();wall.mockRestore();}
  });
  it('bounds the outbound call journal by the actual bridge and agent token expiries',async()=>{
    const now=Math.floor(Date.now()/1000)*1000+789;const wall=vi.spyOn(Date,'now').mockReturnValue(now);
    const create=vi.spyOn(RoomServiceClient.prototype,'createRoom').mockResolvedValue({} as Awaited<ReturnType<RoomServiceClient['createRoom']>>);
    const remove=vi.spyOn(RoomServiceClient.prototype,'deleteRoom').mockResolvedValue(undefined);
    let f:Awaited<ReturnType<typeof fixture>>|undefined;
    try{
      f=await fixture(false,true);const requestId=randomUUID();await f.calls.requestCallback(f.binding.id,requestId);const active=f;
      await until(()=>active.control.callback.mock.calls.length===1);await until(async()=>(await active.record(requestId))?.preparing===false);
      const sent=f.control.callback.mock.calls[0]![1] as {participant_token:string};const prepared=await f.rooms.create.mock.results[0]!.value;
      const expiry=(token:string)=>(JSON.parse(Buffer.from(token.split('.')[1]!,'base64url').toString()) as {exp:number}).exp*1000;
      const tokenLimit=Math.min(expiry(sent.participant_token),expiry(prepared.agentToken));
      expect(f.rooms.create.mock.calls[0]![0].expiresAt%1000).toBe(789);expect(tokenLimit%1000).toBe(0);expect(prepared.expiresAt).toBe(tokenLimit);
      expect((await f.record(requestId))!.expiresAt).toBeLessThanOrEqual(tokenLimit);
      await f.calls.requestCallback(f.binding.id,requestId);expect(f.control.callback).toHaveBeenCalledOnce();expect(create).toHaveBeenCalledOnce();
    }finally{await f?.calls.stop();create.mockRestore();remove.mockRestore();wall.mockRestore();}
  });
  it('deduplicates concurrent callback actions and dials only once after media is ready', async () => {
    const f = await fixture(); const requestId = randomUUID();
    const results = await Promise.all(Array.from({ length: 5 }, () => f.calls.requestCallback(f.binding.id, requestId)));
    expect(results.every((r) => r.request_id === requestId)).toBe(true);
    await until(() => f.control.callback.mock.calls.length === 1);
    expect(f.rooms.create).toHaveBeenCalledOnce(); expect(f.voice.start).toHaveBeenCalledOnce();
    const input = f.control.callback.mock.calls[0]![1] as Record<string, unknown>;
    expect(input.request_id).toBe(requestId); expect(input.binding_id).toBe(f.binding.scope!.binding_id);
    expect(input).not.toHaveProperty('to'); expect(input).not.toHaveProperty('destination');
    await until(async () => (await f.record(requestId))?.preparing === false);
    await f.calls.end(requestId, 'test_end');
    await f.calls.requestCallback(f.binding.id, requestId);
    expect(f.control.callback).toHaveBeenCalledOnce();
    expect(f.setup.cleanupCall).toHaveBeenCalledWith(f.binding.id, f.remoteCallId);
    expect((await f.record(requestId))?.terminal).toBe(true);
  });

  it('enforces off before allocating a callback room', async () => {
    const f = await fixture(); f.control.policy.mockResolvedValue({ enabled: false });
    await expect(f.calls.requestCallback(f.binding.id)).rejects.toThrow('outbound_disabled');
    expect(f.rooms.create).not.toHaveBeenCalled(); expect(f.control.callback).not.toHaveBeenCalled();
  });

  it('does not dial after disconnect during voice preparation', async () => {
    const f = await fixture(); const joined = deferred<void>(); f.handle.joined = joined.promise;
    const result = await f.calls.requestCallback(f.binding.id);
    await until(() => f.voice.start.mock.calls.length === 1);
    await f.store.mutate<Binding>('bindings', f.binding.id, (b) => ({ ...b, status: 'disconnecting', pairingGeneration: b.pairingGeneration + 1 }));
    await f.calls.disconnect(f.binding.id); joined.resolve();
    await until(async () => (await f.record(result.request_id))?.terminal === true);
    expect(f.control.callback).not.toHaveBeenCalled(); expect(f.handle.greet).not.toHaveBeenCalled();
  });

  it('reconciles an ambiguous dial without submitting it again and then cleans its real call ID', async () => {
    const f = await fixture(); f.control.callback.mockRejectedValue(new ChertError('network', undefined, 'lost_response'));
    const result = await f.calls.requestCallback(f.binding.id);
    await until(async () => (await f.record(result.request_id))?.dialUncertain === true);
    await f.calls.requestCallback(f.binding.id, result.request_id);
    f.control.callbackStatus.mockResolvedValue({ status: 'dialing', call_id: f.remoteCallId });
    await f.calls.retryCleanup();
    expect(f.control.callback).toHaveBeenCalledOnce(); expect(f.control.callbackStatus).toHaveBeenCalledWith('scoped-token', result.request_id);
    await f.calls.end(result.request_id, 'disconnected');
    expect(f.setup.cleanupCall).toHaveBeenCalledWith(f.binding.id, f.remoteCallId);
    expect((await f.record(result.request_id))?.terminal).toBe(true);
  });

  it('a denied callback ends its room without redialing or waiting for a remote call ID', async () => {
    const f = await fixture(); f.control.callback.mockResolvedValue({ status: 'denied', reason: 'quiet_hours' });
    const result = await f.calls.requestCallback(f.binding.id);
    await until(async () => (await f.record(result.request_id))?.terminal === true);
    expect(f.rooms.delete).toHaveBeenCalledOnce(); expect(f.control.callback).toHaveBeenCalledOnce();
    expect(f.setup.cleanupCall).not.toHaveBeenCalled();
    await f.calls.requestCallback(f.binding.id, result.request_id); expect(f.control.callback).toHaveBeenCalledOnce();
  });

  it('crash recovery retains an uncertain dial until status lookup can identify and end it', async () => {
    const f = await fixture(); f.control.callback.mockRejectedValue(new ChertError('network', undefined, 'lost_response'));
    const result = await f.calls.requestCallback(f.binding.id);
    await until(async () => (await f.record(result.request_id))?.preparing === false);
    await f.calls.recover(); expect((await f.record(result.request_id))?.terminal).toBe(false);
    expect((await f.record(result.request_id))?.state).toBe('cleanup');
    f.control.callbackStatus.mockResolvedValue({ status: 'active', call_id: f.remoteCallId });
    await f.calls.retryCleanup();
    expect(f.control.callback).toHaveBeenCalledOnce();
    expect(f.setup.cleanupCall).toHaveBeenCalledWith(f.binding.id, f.remoteCallId);
    expect((await f.record(result.request_id))?.terminal).toBe(true);
  });
});

describe('call bridge with the real durable turn service', () => {
  it.each(['inbound', 'outbound'])('carries a %s call through authenticated app callbacks and cleans up', async (direction) => {
    const f = await fixture(true); f.control.callReadiness.mockResolvedValue('ready');
    let callId: string;
    if (direction === 'inbound') {
      const offer = f.offer(); callId = offer.call_id;
      expect((await f.calls.incoming(f.binding.id, offer)).action).toBe('accept');
    } else {
      callId = (await f.calls.requestCallback(f.binding.id)).request_id;
      await until(async () => (await f.record(callId))?.preparing === false);
    }
    await until(() => f.handle.greet.mock.calls.length === 1);
    const spec = f.voice.start.mock.calls[0]![0];
    const result = []; for await (const value of spec.reply('A complete synthetic caller turn.', new AbortController().signal)) result.push(value);
    expect(result).toEqual([{ type: 'phrase', text: 'Integrated Kin reply.' }]);
    expect(f.appDeliveries).toHaveLength(1);
    expect(f.appDeliveries[0]?.callId).toBe(callId);
    expect(f.appDeliveries[0]?.kinId).toBe('test-kin');
    expect((await f.store.list('turns'))[0]?.state).toBe('complete');
    await f.calls.end(callId, 'test_hangup');
    expect((await f.record(callId))?.terminal).toBe(true);
    expect(f.rooms.delete).toHaveBeenCalledOnce();
  });
});
