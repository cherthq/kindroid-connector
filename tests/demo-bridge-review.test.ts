import {afterEach,describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {MemoryStore,type Collection,type RecordValue,type RecordKey,type StoreTransaction} from '../src/store.js';
import {Sealer} from '../src/seal.js';
import {DirectDemoTransport,type DirectTurn} from '../src/kindroid/direct-demo.js';
import type {Binding,CallRecord} from '../src/models.js';
import type {TurnOutput} from '../src/kindroid/turns.js';

class GateStore extends MemoryStore {
  afterGet?:(collection:Collection,id:string,row:RecordValue|undefined)=>Promise<void>;
  afterTransaction?:()=>Promise<void>;
  override async transaction<T>(keys:RecordKey[],fn:(tx:StoreTransaction)=>T):Promise<T>{
    const result=await super.transaction(keys,fn);await this.afterTransaction?.();return result;
  }
  override async get<T extends RecordValue>(collection:Collection,id:string):Promise<T|undefined>{
    const row=await super.get<T>(collection,id);await this.afterGet?.(collection,id,row);return row;
  }
}
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(r=>{resolve=r;});return {promise,resolve};}
async function collect(stream:AsyncIterable<TurnOutput>){const values=[];for await(const value of stream)values.push(value);return values;}
const closes:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const close of closes.splice(0))await close();});
async function fixture(network:typeof fetch=async()=>new Response('Synthetic answer.')){
  const store=new GateStore(),bindingId=randomUUID(),seal=new Sealer(new Map([[1,Buffer.alloc(32,22)]]));let now=1_000;
  const fetcher=vi.fn(network),transport=new DirectDemoTransport({store,seal,bindingId,kinId:'synthetic-demo',apiKey:'kn_synthetic',fetch:fetcher,now:()=>now});
  closes.push(()=>transport.close());await transport.ensureBinding();
  async function call(){
    await store.mutate<Binding>('bindings',bindingId,b=>({...b,status:'ready'}));const id=randomUUID();
    await store.claimCall({id,bindingId,terminal:false,state:'active',expiresAt:now+60_000});return id;
  }
  async function ended(id:string){await transport.cancelCall(id);await store.transaction([{collection:'bindings',id:bindingId},{collection:'calls',id}],tx=>{
    tx.put('calls',{...tx.get('calls',id)!,terminal:true,state:'ended'});const b=tx.get<Binding>('bindings',bindingId)!;delete b.activeCallId;tx.put('bindings',b);
  });}
  return {store,bindingId,transport,fetcher,call,ended,advance:()=>{now+=61_000;}};
}
describe('independent direct-call race review',()=>{
  it('waits for in-flight journal admission during shutdown and never sends after close',async()=>{
    const f=await fixture(),entered=deferred(),release=deferred(),turnId=randomUUID();let gated=false;
    f.store.afterTransaction=async()=>{if(!gated){gated=true;entered.resolve();await release.promise;}};
    const work=collect(f.transport.streamMessage(f.bindingId,turnId,'Shutdown race'));void work.catch(()=>{});await entered.promise;
    let closed=false;const ending=f.transport.close().then(()=>{closed=true;});await new Promise(r=>setImmediate(r));
    const closedBeforeAdmissionFinished=closed;release.resolve();await Promise.allSettled([work,ending]);
    expect(closedBeforeAdmissionFinished).toBe(false);expect(f.fetcher).not.toHaveBeenCalled();
    expect((await f.store.get<DirectTurn>('turns',turnId))?.state).toBe('cancelled');
    expect((await f.store.get<Binding>('bindings',f.bindingId))?.kindroidBlockedTurnId).toBeUndefined();
  });
  it.each(['abort','cancel-call','expiry'])('checks %s again after delayed durable reads, before sending upstream',async reason=>{
    const f=await fixture(),callId=await f.call(),turnId=randomUUID(),entered=deferred(),release=deferred(),abort=new AbortController();let intercepted=false;
    f.store.afterGet=async(collection,id,row)=>{
      if(intercepted||collection!=='calls'||id!==callId||!row)return;
      intercepted=true;entered.resolve();await release.promise;
    };
    const work=collect(f.transport.streamCallTurn(f.bindingId,callId,turnId,'Question',abort.signal));void work.catch(()=>{});await entered.promise;
    if(reason==='abort')abort.abort();else if(reason==='cancel-call')await f.transport.cancelCall(callId);else f.advance();
    release.resolve();await work.catch(()=>{});
    await vi.waitFor(async()=>expect((await f.store.get<DirectTurn>('turns',turnId))?.state).toBe('cancelled'));
    expect(f.fetcher).not.toHaveBeenCalled();expect((await f.store.get<Binding>('bindings',f.bindingId))?.kindroidBlockedTurnId).toBeUndefined();
  });
  it('does not let call cleanup admit a browser turn until the cancelled provider request settles',async()=>{
    const opened=deferred();let body!:ReadableStreamDefaultController<Uint8Array>;let sends=0;
    const f=await fixture(async()=>++sends===1?new Response(new ReadableStream({start(c){body=c;opened.resolve();}})):new Response('Browser answer.'));
    const callId=await f.call(),turnId=randomUUID();const iterator=f.transport.streamCallTurn(f.bindingId,callId,turnId,'Call question')[Symbol.asyncIterator]();const reading=iterator.next();await opened.promise;
    await f.ended(callId);expect((await reading).done).toBe(true);expect(await f.transport.isReady(f.bindingId)).toBe(false);
    await expect(collect(f.transport.streamMessage(f.bindingId,randomUUID(),'Too early'))).rejects.toThrow('turn_requires_reconciliation');
    expect(f.fetcher).toHaveBeenCalledOnce();body.enqueue(new TextEncoder().encode('Late call answer.'));body.close();
    await vi.waitFor(async()=>expect((await f.store.get<CallRecord>('calls',callId))?.kindroidTurnId).toBeUndefined());
    expect(await f.transport.isReady(f.bindingId)).toBe(true);
    expect(await collect(f.transport.streamMessage(f.bindingId,randomUUID(),'Browser question'))).toEqual([{type:'phrase',text:'Browser answer.'}]);expect(f.fetcher).toHaveBeenCalledTimes(2);
  });
  it.each(['message-to-call','call-to-message'])('rejects cross-purpose replay %s without another send',async direction=>{
    const f=await fixture(),turnId=randomUUID();
    if(direction==='message-to-call'){
      await collect(f.transport.streamMessage(f.bindingId,turnId,'Same text'));const callId=await f.call();
      await expect(collect(f.transport.streamCallTurn(f.bindingId,callId,turnId,'Same text'))).rejects.toThrow('message_conflict');
    }else{
      const callId=await f.call();await collect(f.transport.streamCallTurn(f.bindingId,callId,turnId,'Same text'));await f.ended(callId);
      await expect(collect(f.transport.streamMessage(f.bindingId,turnId,'Same text'))).rejects.toThrow('message_conflict');
    }
    expect(f.fetcher).toHaveBeenCalledOnce();
  });
});
