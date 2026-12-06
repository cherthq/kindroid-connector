import {afterEach,describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {MemoryStore} from '../src/store.js';
import {Sealer,fieldAad} from '../src/seal.js';
import {DirectDemoTransport,type DirectTurn} from '../src/kindroid/direct-demo.js';
import {DemoTransportBridge,type ConversationTransport} from '../src/kindroid/demo-bridge.js';
import {TurnService,type TurnOutput} from '../src/kindroid/turns.js';
import type {Binding,CallRecord} from '../src/models.js';

const closing:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const close of closing.splice(0))await close();});
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>{resolve=r;});return {promise,resolve};};
async function collect(iterable:AsyncIterable<TurnOutput>){const result=[];for await(const out of iterable)result.push(out);return result;}
async function fixture(fetchImpl?:typeof fetch){
 const store=new MemoryStore();const seal=new Sealer(new Map([[1,Buffer.alloc(32,17)]]));const bindingId=randomUUID();let time=Date.now();
 const fetcher=vi.fn<typeof fetch>(fetchImpl??(async()=>new Response('Shared reply.')));
 const options={store,seal,bindingId,kinId:'demo-kin',apiKey:'kn_synthetic',fetch:fetcher,now:()=>time};
 const transport=new DirectDemoTransport(options);await transport.ensureBinding();closing.push(()=>transport.close());
 const reserve=async()=>{
  await store.mutate<Binding>('bindings',bindingId,b=>({...b,status:'ready'}));
  // The transport receives an existing call admitted by the separate Chert layer.
  const id=randomUUID();const scope={project_id:randomUUID(),line_id:randomUUID(),binding_id:randomUUID(),binding_epoch:1,instance_id:randomUUID(),connection_generation:1};
  const row:CallRecord={id,bindingId,requestId:randomUUID(),scope,createdAt:time,expiresAt:time+90_000,state:'active',terminal:false,roomName:'fixture',callerDigest:'verified-fixture',direction:'inbound'};
  expect(await store.claimCall(row)).toBe(true);return id;
 };
 return {store,seal,bindingId,fetcher,transport,options,reserve,advance:(ms:number)=>{time+=ms;}};
}

describe('shared demo message and call transport',()=>{
 it('shares a durable six-per-minute budget across messages and call turns',async()=>{
  const f=await fixture();for(let i=0;i<2;i++)await collect(f.transport.streamMessage(f.bindingId,randomUUID(),'Message'));
  const callId=await f.reserve();for(let i=0;i<4;i++)await collect(f.transport.streamCallTurn(f.bindingId,callId,randomUUID(),'Spoken question'));
  const rejected=randomUUID();await expect(collect(f.transport.streamCallTurn(f.bindingId,callId,rejected,'Seventh'))).rejects.toThrow('rate_limited');
  expect(await f.store.get('turns',rejected)).toBeUndefined();expect((await f.store.get<CallRecord>('calls',callId))?.kindroidTurnId).toBeUndefined();expect(f.fetcher).toHaveBeenCalledTimes(6);
  const restarted=new DirectDemoTransport(f.options);closing.push(()=>restarted.close());await restarted.ensureBinding();
  await expect(collect(restarted.streamCallTurn(f.bindingId,callId,randomUUID(),'After restart'))).rejects.toThrow('rate_limited');
  f.advance(60_001);await collect(restarted.streamCallTurn(f.bindingId,callId,randomUUID(),'New window'));expect(f.fetcher).toHaveBeenCalledTimes(7);
 });
 it('charges neither duplicate IDs nor validation failures and does not reset on clock rollback',async()=>{
  const f=await fixture();const id=randomUUID();await collect(f.transport.streamMessage(f.bindingId,id,'Once'));
  await expect(collect(f.transport.streamMessage(f.bindingId,id,'Once'))).rejects.toThrow('message_already_processed');
  await expect(collect(f.transport.streamCallTurn(f.bindingId,randomUUID(),randomUUID(),'No call'))).rejects.toThrow('call_unavailable');
  await expect(collect(f.transport.streamMessage(f.bindingId,randomUUID(),'x'.repeat(4001)))).rejects.toThrow();
  expect((await f.store.get<Binding>('bindings',f.bindingId))?.demoProviderBudget).toMatchObject({minuteCount:1,dayCount:1});
  for(let i=0;i<5;i++)await collect(f.transport.streamMessage(f.bindingId,randomUUID(),'Next'));
  f.advance(-60_001);await expect(collect(f.transport.streamMessage(f.bindingId,randomUUID(),'Backwards clock'))).rejects.toThrow('rate_limited');expect(f.fetcher).toHaveBeenCalledTimes(6);
 });
 it('retains the sixty-per-day ceiling through minute resets and process restart',async()=>{
  const f=await fixture();for(let minute=0;minute<10;minute++){for(let i=0;i<6;i++)await collect(f.transport.streamMessage(f.bindingId,randomUUID(),'Budgeted'));f.advance(60_001);}
  const restarted=new DirectDemoTransport(f.options);closing.push(()=>restarted.close());await expect(collect(restarted.streamMessage(f.bindingId,randomUUID(),'Over day budget'))).rejects.toThrow('rate_limited');expect(f.fetcher).toHaveBeenCalledTimes(60);
  f.advance(86_400_000);await collect(restarted.streamMessage(f.bindingId,randomUUID(),'Next day'));expect(f.fetcher).toHaveBeenCalledTimes(61);
 });
 it('atomically permits only one send and one quota charge when two transports race',async()=>{
  const f=await fixture();const second=new DirectDemoTransport(f.options);closing.push(()=>second.close());
  const outcomes=await Promise.allSettled([collect(f.transport.streamMessage(f.bindingId,randomUUID(),'A')),collect(second.streamMessage(f.bindingId,randomUUID(),'B'))]);
  expect(outcomes.filter(o=>o.status==='fulfilled')).toHaveLength(1);expect(f.fetcher).toHaveBeenCalledOnce();expect((await f.store.get<Binding>('bindings',f.bindingId))?.demoProviderBudget).toMatchObject({minuteCount:1,dayCount:1});
 });
 it('reserves the Kin for a real active call, denies web/messages, and seals the call reply',async()=>{
  const f=await fixture();const callId=await f.reserve();const id=randomUUID();
  await expect(collect(f.transport.streamMessage(f.bindingId,randomUUID(),'Browser message'))).rejects.toThrow('call_in_progress');
  expect(await f.transport.isReady(f.bindingId)).toBe(false);
  expect(await collect(f.transport.streamCallTurn(f.bindingId,callId,id,'Spoken question'))).toEqual([{type:'phrase',text:'Shared reply.'}]);
  const row=await f.store.get<DirectTurn>('turns',id);expect(row).toMatchObject({purpose:'call',callId,state:'complete'});
  expect(f.seal.open(row!.reply!,fieldAad(id,'reply'))).toBe('Shared reply.');
  expect(JSON.stringify(row)).not.toContain('Shared reply.');expect(JSON.stringify(row)).not.toContain('Spoken question');
  expect((await f.store.get<Binding>('bindings',f.bindingId))?.activeCallId).toBe(callId);
  expect((await f.store.get<CallRecord>('calls',callId))?.kindroidTurnId).toBeUndefined();
  await expect(f.transport.messageResult(f.bindingId,id)).rejects.toThrow('message_conflict');
 });
 it('does not replay stable utterance IDs and rejects cross-call reuse',async()=>{
  const f=await fixture();const callId=await f.reserve();const id=randomUUID();
  await collect(f.transport.streamCallTurn(f.bindingId,callId,id,'Question'));
  await expect(collect(f.transport.streamCallTurn(f.bindingId,callId,id,'Question'))).rejects.toThrow('message_already_processed');
  await expect(collect(f.transport.streamCallTurn(f.bindingId,randomUUID(),id,'Question'))).rejects.toThrow('message_conflict');
  await expect(collect(f.transport.streamCallTurn(f.bindingId,callId,id,'Changed'))).rejects.toThrow('message_conflict');
  expect(f.fetcher).toHaveBeenCalledOnce();
 });
 it.each(['missing','terminal','preparing','expired','other-binding','no-reservation'])('rejects a %s call before a provider send',async kind=>{
  const f=await fixture();let callId=await f.reserve();
  if(kind==='missing')callId=randomUUID();
  else if(kind==='no-reservation')await f.store.mutate<Binding>('bindings',f.bindingId,b=>({...b,activeCallId:undefined}));
  else await f.store.mutate<CallRecord>('calls',callId,c=>({...c,...(kind==='terminal'?{terminal:true}:kind==='preparing'?{state:'preparing' as const}:kind==='expired'?{expiresAt:0}:{bindingId:randomUUID()})}));
  await expect(collect(f.transport.streamCallTurn(f.bindingId,callId,randomUUID(),'Question'))).rejects.toThrow('call_unavailable');expect(f.fetcher).not.toHaveBeenCalled();
 });
 it('supports long bounded iMessage text while native voice remains unavailable',async()=>{
  const f=await fixture();await collect(f.transport.streamMessage(f.bindingId,randomUUID(),'x'.repeat(4000)));
  await expect(collect(f.transport.streamMessage(f.bindingId,randomUUID(),'x'.repeat(4001)))).rejects.toThrow();
  await expect(collect(f.transport.stream(f.bindingId,randomUUID(),'Question','native'))).rejects.toThrow('native_voice_unavailable');expect(f.fetcher).toHaveBeenCalledOnce();
 });
 it('detaches cancelled-call playback and drains the provider before releasing the turn lock',async()=>{
  const opened=deferred();let body!:ReadableStreamDefaultController<Uint8Array>;
  const f=await fixture(async()=>new Response(new ReadableStream({start(c){body=c;opened.resolve();}})));
  const callId=await f.reserve();const id=randomUUID();const iterator=f.transport.streamCallTurn(f.bindingId,callId,id,'Question')[Symbol.asyncIterator]();const first=iterator.next();await opened.promise;
  body.enqueue(new TextEncoder().encode('First phrase. '));expect((await first).value).toEqual({type:'phrase',text:'First phrase.'});
  const pending=iterator.next();await f.transport.cancelCall(callId);expect((await pending).done).toBe(true);
  expect((await f.store.get<DirectTurn>('turns',id))?.playbackCancelled).toBe(true);
  expect((await f.store.get<Binding>('bindings',f.bindingId))?.kindroidBlockedTurnId).toBe(id);
  body.enqueue(new TextEncoder().encode('Late phrase.'));body.close();
  await vi.waitFor(async()=>expect((await f.store.get<DirectTurn>('turns',id))?.state).toBe('complete'));
  expect((await f.store.get<Binding>('bindings',f.bindingId))?.kindroidBlockedTurnId).toBeUndefined();expect(f.fetcher).toHaveBeenCalledOnce();
 });
 it('waits for an interrupted utterance to settle before the next call turn',async()=>{
  const opened=deferred();let body!:ReadableStreamDefaultController<Uint8Array>;let count=0;
  const f=await fixture(async()=>++count===1?new Response(new ReadableStream({start(c){body=c;opened.resolve();}})):new Response('Second answer.'));
  const callId=await f.reserve();const abort=new AbortController();const first=f.transport.streamCallTurn(f.bindingId,callId,randomUUID(),'First',abort.signal)[Symbol.asyncIterator]();const firstRead=first.next();await opened.promise;abort.abort();expect((await firstRead).done).toBe(true);
  const next=collect(f.transport.streamCallTurn(f.bindingId,callId,randomUUID(),'Second'));
  await new Promise(r=>setImmediate(r));expect(f.fetcher).toHaveBeenCalledOnce();body.enqueue(new TextEncoder().encode('First answer.'));body.close();
  expect(await next).toEqual([{type:'phrase',text:'Second answer.'}]);expect(f.fetcher).toHaveBeenCalledTimes(2);
 });
 it('keeps an uncertain call turn as a record without resending it or blocking the next turn',async()=>{
  const f=await fixture(async()=>{throw new Error('unknown upstream outcome');});const callId=await f.reserve();const id=randomUUID();
  await expect(collect(f.transport.streamCallTurn(f.bindingId,callId,id,'Question'))).rejects.toThrow('transport_error');
  const restarted=new DirectDemoTransport(f.options);closing.push(()=>restarted.close());await restarted.recover();
  expect((await f.store.get<DirectTurn>('turns',id))?.state).toBe('uncertain');
  expect((await f.store.get<Binding>('bindings',f.bindingId))?.kindroidBlockedTurnId).toBeUndefined();
  expect((await f.store.get<CallRecord>('calls',callId))?.kindroidTurnId).toBeUndefined();
  // The old turn is never sent again; only the new question reaches the provider.
  await expect(collect(restarted.streamCallTurn(f.bindingId,callId,id,'Question'))).rejects.toThrow();
  expect(f.fetcher).toHaveBeenCalledOnce();
  // A new question is admitted rather than refused as turn_requires_reconciliation.
  await expect(collect(restarted.streamCallTurn(f.bindingId,callId,randomUUID(),'New'))).rejects.toThrow('transport_error');
  expect(f.fetcher).toHaveBeenCalledTimes(2);
 });
 it('releases a block that an earlier release left on a finished turn',async()=>{
  const f=await fixture();const id=randomUUID();
  await f.store.put<DirectTurn>('turns',{id,bindingId:f.bindingId,purpose:'message',transport:'direct-demo',state:'uncertain',createdAt:0,expiresAt:1,requestDigest:'digest',characters:0});
  await f.store.mutate<Binding>('bindings',f.bindingId,b=>({...b,kindroidBlockedTurnId:id}));
  await f.transport.recover();expect((await f.store.get<Binding>('bindings',f.bindingId))?.kindroidBlockedTurnId).toBeUndefined();
  expect((await f.store.get<DirectTurn>('turns',id))?.state).toBe('uncertain');expect(f.fetcher).not.toHaveBeenCalled();
 });
 it('recovers an interrupted running journal without any provider resend',async()=>{
  const f=await fixture();const callId=await f.reserve();const id=randomUUID();
  await f.store.put<DirectTurn>('turns',{id,bindingId:f.bindingId,callId,purpose:'call',transport:'direct-demo',state:'running',createdAt:0,expiresAt:1,requestDigest:'digest',characters:0});
  await f.store.mutate<Binding>('bindings',f.bindingId,b=>({...b,kindroidBlockedTurnId:id}));await f.store.mutate<CallRecord>('calls',callId,c=>({...c,kindroidTurnId:id}));
  await f.transport.recover();expect((await f.store.get<DirectTurn>('turns',id))?.state).toBe('uncertain');expect((await f.store.get<Binding>('bindings',f.bindingId))?.kindroidBlockedTurnId).toBeUndefined();expect(f.fetcher).not.toHaveBeenCalled();
 });
 it('selects the direct transport only for the configured demo binding',async()=>{
  const f=await fixture();const apps:ConversationTransport={stream:vi.fn(async function*(){yield {type:'phrase' as const,text:'Private app'};}),streamMessage:vi.fn(async function*(){yield {type:'phrase' as const,text:'Private message'};}),messageResult:vi.fn(async()=>undefined),cancelCall:vi.fn(async()=>{})};
  const bridge=new DemoTransportBridge(apps,f.transport);const privateId=randomUUID();
  expect(await collect(bridge.streamMessage(f.bindingId,randomUUID(),'Demo'))).toEqual([{type:'phrase',text:'Shared reply.'}]);expect(apps.streamMessage).not.toHaveBeenCalled();
  expect(await collect(bridge.streamMessage(privateId,randomUUID(),'Private'))).toEqual([{type:'phrase',text:'Private message'}]);expect(apps.streamMessage).toHaveBeenCalledOnce();
  await collect(bridge.stream(privateId,randomUUID(),'Private voice','native'));expect(apps.stream).toHaveBeenCalledOnce();await bridge.cancelCall(randomUUID());expect(apps.cancelCall).toHaveBeenCalledOnce();
 });
});
