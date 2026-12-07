import {afterEach,describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {TurnService} from '../src/kindroid/turns.js';
import {DirectDemoTransport} from '../src/kindroid/direct-demo.js';
import {KindroidDemo} from '../src/kindroid/demo.js';
import {MemoryStore} from '../src/store.js';
import {Sealer} from '../src/seal.js';
import type {Binding} from '../src/models.js';
const cleanup:Array<()=>Promise<void>>=[];afterEach(async()=>{for(const fn of cleanup.splice(0))await fn();});
function deferred<T>(){let resolve!:(v:T)=>void;const promise=new Promise<T>(r=>{resolve=r;});return {promise,resolve};}
async function fixture(fetchImpl?:typeof fetch){
 const store=new MemoryStore();const seal=new Sealer(new Map([[1,Buffer.alloc(32,19)]]));const bindingId=randomUUID();
 const fetcher=vi.fn<typeof fetch>(fetchImpl??(async()=>new Response('Synthetic reply.')));
 const config={store,seal,bindingId,kinId:'fixed-demo-kin',apiKey:'kn_synthetic-only',fetch:fetcher};const transport=new DirectDemoTransport(config);cleanup.push(()=>transport.close());await transport.ensureBinding();
 return {store,seal,bindingId,fetcher,config,transport};
}
describe('owner-authorized direct demo transport',()=>{
 it('sends only the fixed Kin, streams text, seals recovery, and never creates call/app credentials',async()=>{
  const f=await fixture();const id=randomUUID();const outputs=[];for await(const o of f.transport.streamMessage(f.bindingId,id,'Hello demo'))outputs.push(o);
  expect(outputs).toEqual([{type:'phrase',text:'Synthetic reply.'}]);expect(f.fetcher).toHaveBeenCalledOnce();
  const [url,init]=f.fetcher.mock.calls[0]!;expect(url).toBe('https://api.kindroid.ai/v1/send-message');expect(JSON.parse(String(init?.body))).toEqual({ai_id:'fixed-demo-kin',message:'Hello demo',stream:true});expect(init?.redirect).toBe('error');
  const binding=await f.store.get<Binding>('bindings',f.bindingId);expect(binding?.pairing).toBeUndefined();expect(binding?.scope).toBeUndefined();expect(binding?.grant).toBe('');expect(await f.store.list('calls')).toEqual([]);
  const rows=JSON.stringify(await f.store.list('turns'));expect(rows).not.toContain('Synthetic reply');expect(rows).not.toContain('kn_synthetic');expect(rows).not.toContain('Hello demo');
  expect(await f.transport.messageResult(f.bindingId,id)).toEqual({state:'complete',text:'Synthetic reply.'});
  await expect(f.transport.streamMessage(f.bindingId,id,'Hello demo')[Symbol.asyncIterator]().next()).rejects.toThrow('message_already_processed');expect(f.fetcher).toHaveBeenCalledOnce();
 });
 it('delivers a phrase before completion and finishes upstream after browser cancellation',async()=>{
  const opened=deferred<void>();let controller!:ReadableStreamDefaultController<Uint8Array>;
  const f=await fixture(async()=>{const body=new ReadableStream<Uint8Array>({start(c){controller=c;opened.resolve();}});return new Response(body);});
  const abort=new AbortController();const id=randomUUID();const iterator=f.transport.streamMessage(f.bindingId,id,'Stream test',abort.signal)[Symbol.asyncIterator]();const first=iterator.next();await opened.promise;
  controller.enqueue(new TextEncoder().encode('First phrase. '));expect((await first).value).toEqual({type:'phrase',text:'First phrase.'});expect(await f.transport.messageResult(f.bindingId,id)).toMatchObject({state:'pending'});
  const ending=iterator.next();abort.abort();expect((await ending).done).toBe(true);
  controller.enqueue(new TextEncoder().encode('Last phrase.'));controller.close();
  for(let i=0;i<100;i++){if((await f.transport.messageResult(f.bindingId,id))?.state==='complete')break;await new Promise(r=>setImmediate(r));}
  expect(await f.transport.messageResult(f.bindingId,id)).toEqual({state:'complete',text:'First phrase. Last phrase.'});expect(await f.transport.isReady(f.bindingId)).toBe(true);
 });
 it('leaves ambiguous provider failures blocked across restart and never retries',async()=>{
  const f=await fixture(async()=>{throw new Error('private provider diagnostics');});const id=randomUUID();
  await expect(f.transport.streamMessage(f.bindingId,id,'Hello')[Symbol.asyncIterator]().next()).rejects.toThrow('transport_error');
  const next=new DirectDemoTransport(f.config);cleanup.push(()=>next.close());await next.ensureBinding();await next.recover();
  expect(await next.messageResult(f.bindingId,id)).toMatchObject({state:'uncertain'});expect(await next.isReady(f.bindingId)).toBe(false);
  await expect(next.streamMessage(f.bindingId,randomUUID(),'Retry')[Symbol.asyncIterator]().next()).rejects.toThrow('turn_requires_reconciliation');expect(f.fetcher).toHaveBeenCalledOnce();
 });
 it('supports the same explicit expired-turn reconciliation without a call record',async()=>{
  const f=await fixture(async()=>{throw new Error('uncertain');});const id=randomUUID();await expect(f.transport.streamMessage(f.bindingId,id,'Hello')[Symbol.asyncIterator]().next()).rejects.toThrow();
  await f.store.mutate('turns',id,row=>({...row,expiresAt:Date.now()-1}));
  const operator=new TurnService({store:f.store,seal:f.seal,fetch:f.fetcher});await operator.reconcile(f.bindingId,id);await operator.close();
  expect(await f.transport.messageResult(f.bindingId,id)).toMatchObject({state:'failed'});expect(await f.transport.isReady(f.bindingId)).toBe(true);expect(f.fetcher).toHaveBeenCalledOnce();
 });
 it.each([401,403,429])('handles definite %i without resend or permanent binding lock',async status=>{
  const f=await fixture(async()=>new Response('private upstream body',{status}));const id=randomUUID();await expect(f.transport.streamMessage(f.bindingId,id,'Hello')[Symbol.asyncIterator]().next()).rejects.toThrow();
  expect(await f.transport.messageResult(f.bindingId,id)).toMatchObject({state:'failed'});expect(await f.transport.isReady(f.bindingId)).toBe(true);expect(f.fetcher).toHaveBeenCalledOnce();
 });
 it('blocks shared stream error markers and does not expose raw upstream diagnostics',async()=>{
  const f=await fixture(async()=>new Response('<<HTTP_ERROR>> private provider diagnostics'));
  const app=new KindroidDemo({enabled:true,bindingId:f.bindingId,publicOrigin:'https://demo.example',store:f.store,turns:f.transport}).routes();
  const response=await app.request('https://demo.example/api/demo/chat',{method:'POST',headers:{origin:'https://demo.example','content-type':'application/json'},body:JSON.stringify({requestId:randomUUID(),message:'Hello'})});const body=await response.text();
  expect(body).toContain('"type":"error"');expect(body).not.toContain('private provider');expect(body).not.toContain('kn_synthetic');expect(await f.transport.isReady(f.bindingId)).toBe(false);
 });
});
