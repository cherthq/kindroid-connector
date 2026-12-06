import {afterEach,describe,expect,it,vi} from 'vitest';
import {randomUUID,generateKeyPairSync,verify} from 'node:crypto';
import {TurnService,type TurnRecord} from '../src/kindroid/turns.js';
import {KindroidDemo} from '../src/kindroid/demo.js';
import {MemoryStore} from '../src/store.js';
import {Sealer,fieldAad} from '../src/seal.js';
import type {Binding} from '../src/models.js';

const cleanup:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const close of cleanup.splice(0))await close();});
function deferred<T>(){let resolve!:(v:T)=>void;const promise=new Promise<T>(r=>{resolve=r;});return {promise,resolve};}
async function fixture(auto=false){
 const store=new MemoryStore();const seal=new Sealer(new Map([[1,Buffer.alloc(32,17)]]));
 const bindingId=randomUUID();const appInstanceId=randomUUID();const auth='Bearer synthetic-app-token';
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 const binding:Binding={id:bindingId,projectId:'',lineId:'',projectName:'Shared demo',grant:'',phone:'',line:'',ownerDigest:'',voice:'connector',kinId:'test-kin',kinName:'Test Kin',pairingGeneration:1,status:'setup',updatedAt:Date.now(),pairing:{appToken:seal.seal(auth.slice(7),fieldAad(bindingId,'appToken')),tokenDigest:seal.digest(auth.slice(7),'app-token'),privateKey:seal.seal(privateKey.export({format:'pem',type:'pkcs8'}).toString(),fieldAad(bindingId,'privateKey')),publicKey:publicKey.export({format:'pem',type:'spki'}).toString(),expiresAt:Date.now()+60_000,appInstanceId,webhook:seal.seal('https://in.kinusercontent.com/synthetic-demo',fieldAad(bindingId,'webhook'))}};
 await store.put('bindings',binding);
 const delivered:Array<Record<string,unknown>>=[];let notification=deferred<void>();
 const network=vi.fn<typeof fetch>(async(_url,init)=>{
  const envelope=JSON.parse(String(init?.body));expect(verify(null,Buffer.from(envelope.payload),publicKey,Buffer.from(envelope.signature,'base64url'))).toBe(true);
  const payload=JSON.parse(Buffer.from(envelope.payload,'base64url').toString());delivered.push(payload);notification.resolve();
  if(auto){const identity=identityFor(payload.turnId);await turns.claim(auth,payload.turnId,identity);await turns.event(auth,payload.turnId,{...identity,sequence:0,type:'phrase',text:'Shared demo reply.'});await turns.event(auth,payload.turnId,{...identity,sequence:1,type:'complete'});}
  return new Response(null,{status:202});
 });
 const turns=new TurnService({store,seal,fetch:network});cleanup.push(()=>turns.close());
 const identityFor=(messageId:string)=>({bindingId,callId:messageId,kinId:'test-kin',appInstanceId,generation:1});
 async function start(messageId=randomUUID(),signal?:AbortSignal){notification=deferred<void>();const iterator=turns.streamMessage(bindingId,messageId,'Private test input.',signal)[Symbol.asyncIterator]();const first=iterator.next();void first.catch(()=>{});await notification.promise;const identity=identityFor(messageId);return {messageId,iterator,first,identity,claim:()=>turns.claim(auth,messageId,identity),event:(sequence:number,value:Record<string,unknown>)=>turns.event(auth,messageId,{...identity,sequence,...value})};}
 return {store,seal,turns,binding,bindingId,network,delivered,auth,identityFor,start};
}

describe('durable message turns without phone calls',()=>{
 it('refuses a message while an actual call owns the binding',async()=>{
  const f=await fixture();await f.store.mutate<Binding>('bindings',f.bindingId,b=>({...b,activeCallId:randomUUID()}));
  await expect(f.turns.streamMessage(f.bindingId,randomUUID(),'Busy call')[Symbol.asyncIterator]().next()).rejects.toThrow('call_in_progress');
  expect(f.network).not.toHaveBeenCalled();expect(await f.store.list('turns')).toEqual([]);
 });
 it('streams from a paired setup binding, seals the recoverable reply, and never creates a call',async()=>{
  const f=await fixture();const run=await f.start();
  expect(await run.claim()).toEqual({execute:true});expect(await run.claim()).toEqual({execute:false});
  await run.event(0,{type:'phrase',text:'First sentence.'});expect((await run.first).value).toEqual({type:'phrase',text:'First sentence.'});
  expect(await f.turns.messageResult(f.bindingId,run.messageId)).toMatchObject({state:'pending'});
  const second=run.iterator.next();await run.event(1,{type:'phrase',text:'Second sentence.'});await second;
  const ending=run.iterator.next();await run.event(2,{type:'complete'});expect((await ending).done).toBe(true);
  expect(await f.turns.messageResult(f.bindingId,run.messageId)).toEqual({state:'complete',text:'First sentence. Second sentence.'});
  expect(await f.store.list('calls')).toEqual([]);
  const rows=JSON.stringify(await f.store.list('turns'));expect(rows).not.toContain('Private test input');expect(rows).not.toContain('First sentence');
  const recovered=new TurnService({store:f.store,seal:f.seal,fetch:f.network});cleanup.push(()=>recovered.close());await recovered.recover();
  expect(await recovered.messageResult(f.bindingId,run.messageId)).toEqual({state:'complete',text:'First sentence. Second sentence.'});
  await expect(recovered.streamMessage(f.bindingId,run.messageId,'Private test input.')[Symbol.asyncIterator]().next()).rejects.toThrow('message_already_processed');
  expect(f.network).toHaveBeenCalledOnce();
 });
 it('refuses message-id conflicts and cross-binding result or callback access',async()=>{
  const f=await fixture();const run=await f.start();
  await expect(f.turns.streamMessage(f.bindingId,run.messageId,'Changed input')[Symbol.asyncIterator]().next()).rejects.toThrow('message_conflict');
  await expect(f.turns.messageResult(randomUUID(),run.messageId)).rejects.toThrow('message_conflict');
  await expect(f.turns.claim(f.auth,run.messageId,{...run.identity,callId:randomUUID()})).rejects.toThrow('turn_identity_mismatch');
  expect(f.network).toHaveBeenCalledOnce();
 });
 it('persists uncertain restart state and never redispatches an interrupted message',async()=>{
  const f=await fixture();const run=await f.start();await run.claim();await f.turns.close();await expect(run.first).rejects.toThrow();
  const recovered=new TurnService({store:f.store,seal:f.seal,fetch:f.network});cleanup.push(()=>recovered.close());await recovered.recover();
  expect(await recovered.messageResult(f.bindingId,run.messageId)).toMatchObject({state:'uncertain'});
  await expect(recovered.streamMessage(f.bindingId,run.messageId,'Private test input.')[Symbol.asyncIterator]().next()).rejects.toThrow('message_requires_reconciliation');
  expect(f.network).toHaveBeenCalledOnce();
 });
 it('stops output on disconnect but permits the claimed upstream message to settle durably',async()=>{
  const f=await fixture();const abort=new AbortController();const run=await f.start(randomUUID(),abort.signal);await run.claim();abort.abort();expect((await run.first).done).toBe(true);
  await run.event(0,{type:'phrase',text:'Final upstream reply.'});await run.event(1,{type:'complete'});
  expect(await f.turns.messageResult(f.bindingId,run.messageId)).toEqual({state:'complete',text:'Final upstream reply.'});
  expect((await f.store.get<Binding>('bindings',f.bindingId))?.kindroidBlockedTurnId).toBeUndefined();
 });
 it('does not confuse a message correlation id with a phone call during cancellation',async()=>{
  const f=await fixture();const run=await f.start();await run.claim();await f.turns.cancelCall(run.messageId);
  await run.event(0,{type:'phrase',text:'Still delivered.'});expect((await run.first).value).toEqual({type:'phrase',text:'Still delivered.'});
  const ending=run.iterator.next();await run.event(1,{type:'complete'});expect((await ending).done).toBe(true);
 });
 it('cancels an unclaimed message without permitting a later delivery to send',async()=>{
  const f=await fixture();const abort=new AbortController();const run=await f.start(randomUUID(),abort.signal);abort.abort();await run.first;
  // Consumer detachment runs an atomic transaction before claim can authorize a send.
  await new Promise(r=>setImmediate(r));
  await expect(run.claim()).rejects.toThrow('turn_unavailable');
  expect(await f.turns.messageResult(f.bindingId,run.messageId)).toMatchObject({state:'failed'});
  expect((await f.store.get<Binding>('bindings',f.bindingId))?.kindroidBlockedTurnId).toBeUndefined();
 });
});

const origin='https://kindroid.example';
async function demoFixture(enabled=true){const f=await fixture(true);const app=new KindroidDemo({enabled,bindingId:f.bindingId,publicOrigin:origin,store:f.store,turns:f.turns}).routes();const post=(body:unknown={requestId:randomUUID(),message:'Hello demo'},headers:Record<string,string>={})=>app.request(origin+'/api/demo/chat',{method:'POST',headers:{origin,'content-type':'application/json',...headers},body:JSON.stringify(body)});return {...f,app,post};}
describe('bounded shared public demo',()=>{
 it('streams disclosure and generated phrases without returning private credentials or history',async()=>{
  const f=await demoFixture();expect(await (await f.app.request(origin+'/api/demo/status')).json()).toEqual({available:true,sharedConversation:true});
  const response=await f.post();expect(response.headers.get('content-type')).toBe('text/event-stream');const text=await response.text();
  expect(text).toContain('event: disclosure');expect(text).toContain('shared conversation');expect(text).toContain('event: phrase');expect(text).toContain('Shared demo reply.');expect(text).toContain('event: complete');
  expect(text).not.toContain(f.bindingId);expect(text).not.toContain(f.auth);expect(text).not.toContain('privateKey');expect(await f.store.list('calls')).toEqual([]);
 });
 it('stays off until explicitly enabled and paired',async()=>{
  const f=await demoFixture(false);expect((await f.post()).status).toBe(503);expect(f.network).not.toHaveBeenCalled();
  expect(await(await f.app.request(origin+'/api/demo/status')).json()).toEqual({available:false,sharedConversation:true});
 });
 it('rejects foreign origins, unsupported content and oversized messages before dispatch',async()=>{
  const f=await demoFixture();expect((await f.post(undefined,{origin:'https://foreign.example'})).status).toBe(403);
  expect((await f.post(undefined,{'content-type':'text/plain'})).status).toBe(415);
  expect((await f.post({requestId:randomUUID(),message:'a'.repeat(1001)})).status).toBe(400);
  expect((await f.post({requestId:randomUUID(),message:'a'.repeat(5000)})).status).toBe(413);
  expect(f.network).not.toHaveBeenCalled();
 });
 it('enforces per-client rate limits without trusting forged forwarding headers',async()=>{
  const f=await demoFixture();for(let i=0;i<3;i++){const response=await f.post(undefined,{'x-forwarded-for':`192.0.2.${i}`});expect(response.status).toBe(200);await response.text();}
  expect((await f.post(undefined,{'x-forwarded-for':'192.0.2.99'})).status).toBe(429);expect(f.network).toHaveBeenCalledTimes(3);
 });
 it.each([6,60])('enforces durable provider caps after a fresh demo instance (%i records)',async count=>{
  const f=await demoFixture();for(let i=0;i<count;i++)await f.store.put('turns',{id:randomUUID(),bindingId:f.bindingId,purpose:'message',createdAt:Date.now()-(count===60?120_000:0)});
  expect((await f.post()).status).toBe(429);expect(f.network).not.toHaveBeenCalled();
 });
 it('deduplicates retried request IDs rather than sending the message twice',async()=>{
  const f=await demoFixture();const body={requestId:randomUUID(),message:'One message'};await(await f.post(body)).text();const result=await(await f.post(body)).text();
  expect(result).toContain('message_already_processed');expect(f.network).toHaveBeenCalledOnce();
 });
});
describe('per-visitor browser limits',()=>{
 async function keyed(){
  const f=await fixture(true);let clock=Date.now();
  const app=new KindroidDemo({enabled:true,bindingId:f.bindingId,publicOrigin:origin,store:f.store,turns:f.turns,now:()=>clock,clientKey:c=>c.req.header('x-real-ip')??''}).routes();
  const post=(ip:string)=>app.request(origin+'/api/demo/chat',{method:'POST',headers:{origin,'content-type':'application/json','x-real-ip':ip},body:JSON.stringify({requestId:randomUUID(),message:'Hello demo'})});
  return {...f,post,advance:(ms:number)=>{clock+=ms;}};
 }
 it('gives each visitor their own minute bucket instead of one shared bucket',async()=>{
  const f=await keyed();for(let i=0;i<3;i++){const r=await f.post('198.51.100.1');expect(r.status).toBe(200);await r.text();}
  expect((await f.post('198.51.100.1')).status).toBe(429);
  const other=await f.post('198.51.100.2');expect(other.status).toBe(200);await other.text();
 });
 it('caps one visitor at 20 messages a day so the shared 60 stays available to others',async()=>{
  const f=await keyed();
  for(let i=0;i<20;i++){f.advance(61_000);const r=await f.post('198.51.100.7');expect(r.status).toBe(200);await r.text();}
  f.advance(61_000);expect((await f.post('198.51.100.7')).status).toBe(429);
  const other=await f.post('198.51.100.8');expect(other.status).toBe(200);await other.text();
 });
});
