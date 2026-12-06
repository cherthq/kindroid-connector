import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {z} from 'zod';
import type {Store,RecordValue} from '../store.js';
import type {Binding} from '../models.js';
import {Sealer,fieldAad} from '../seal.js';
import {KindroidTurnError,type TurnOutput} from './turns.js';

interface DirectTurn extends RecordValue {
 id:string;bindingId:string;purpose:'message';transport:'direct-demo';state:'running'|'complete'|'uncertain'|'error'|'cancelled';
 createdAt:number;expiresAt:number;requestDigest:string;reply?:string;characters:number;endedAt?:number;errorCode?:string;
}
export interface DirectDemoOptions {store:Store;seal:Sealer;bindingId:string;kinId:string;apiKey:string;fetch?:typeof fetch;now?:()=>number;}
const assert:(ok:unknown,code:string)=>asserts ok=(ok,code)=>{if(!ok)throw new KindroidTurnError(code);};
/** Only the owner's explicitly shared test Kin uses this server-held account key. */
export class DirectDemoTransport {
 private readonly now:()=>number;private readonly fetchImpl:typeof fetch;
 private readonly running=new Map<string,{abort:AbortController;work:Promise<void>}>();private closing=false;
 constructor(private readonly options:DirectDemoOptions){
  z.string().uuid().parse(options.bindingId);z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).parse(options.kinId);assert(options.apiKey.startsWith('kn_'),'demo_key_required');
  this.now=options.now??Date.now;this.fetchImpl=options.fetch??fetch;
 }
 async ensureBinding(){
  const {store,bindingId,kinId}=this.options;
  await store.transaction([{collection:'bindings',id:bindingId}],tx=>{
   const current=tx.get<Binding>('bindings',bindingId);
   if(current){assert(current.kind==='shared-demo'&&current.kinId===kinId,'demo_binding_conflict');return;}
   // No Chert grant, phone, relay, app installation or call record is invented.
   tx.put<Binding>('bindings',{id:bindingId,kind:'shared-demo',projectId:'',projectName:'Shared demo',lineId:'',grant:'',phone:'',line:'',ownerDigest:'',kinId,kinName:'Leilani',voice:'connector',status:'setup',pairingGeneration:0,updatedAt:this.now()});
  });
 }
 async isReady(bindingId:string){const b=await this.options.store.get<Binding>('bindings',bindingId);return !this.closing&&bindingId===this.options.bindingId&&b?.kind==='shared-demo'&&b.status==='setup'&&b.kinId===this.options.kinId&&!b.kindroidBlockedTurnId;}
 async messageResult(bindingId:string,messageId:string):Promise<{state:'complete';text:string}|{state:'pending'|'uncertain'|'failed';code?:string}|undefined>{
  assert(bindingId===this.options.bindingId,'message_conflict');z.string().uuid().parse(messageId);
  const row=await this.options.store.get<DirectTurn>('turns',messageId);if(!row)return;
  assert(row.bindingId===bindingId&&row.transport==='direct-demo','message_conflict');
  if(row.state==='complete'){assert(row.reply,'message_result_missing');return {state:'complete',text:this.options.seal.open(row.reply,fieldAad(row.id,'reply'))};}
  return {state:row.state==='running'?'pending':row.state==='uncertain'?'uncertain':'failed',code:row.errorCode};
 }
 async *streamMessage(bindingId:string,messageId:string,text:string,signal?:AbortSignal):AsyncIterable<TurnOutput>{
  assert(!this.closing&&bindingId===this.options.bindingId,'demo_unavailable');z.string().uuid().parse(messageId);z.string().trim().min(1).max(1000).parse(text);signal?.throwIfAborted();
  const {store,seal}=this.options;const digest=seal.digest(text,'turn-input');
  await store.transaction([{collection:'bindings',id:bindingId},{collection:'turns',id:messageId}],tx=>{
   const existing=tx.get<DirectTurn>('turns',messageId);
   if(existing){assert(existing.bindingId===bindingId&&existing.transport==='direct-demo'&&existing.requestDigest===digest,'message_conflict');throw new KindroidTurnError(existing.state==='complete'?'message_already_processed':'message_requires_reconciliation');}
   const binding=tx.get<Binding>('bindings',bindingId);assert(binding?.kind==='shared-demo'&&binding.status==='setup'&&binding.kinId===this.options.kinId,'demo_unavailable');assert(!binding.kindroidBlockedTurnId,'turn_requires_reconciliation');
   binding.kindroidBlockedTurnId=messageId;tx.put('bindings',binding);tx.put<DirectTurn>('turns',{id:messageId,bindingId,purpose:'message',transport:'direct-demo',state:'running',createdAt:this.now(),expiresAt:this.now()+120_000,requestDigest:digest,characters:0});
  });
  const queue:TurnOutput[]=[];let notify=()=>{};let finished=false;let detached=false;let failure:unknown;
  const detach=()=>{detached=true;queue.length=0;notify();};signal?.addEventListener('abort',detach,{once:true});if(signal?.aborted)detach();
  const abort=new AbortController();
  const work=this.perform(messageId,text,abort.signal,()=>signal?.aborted===true,phrase=>{if(!detached){assert(queue.length<256,'consumer_backpressure');queue.push({type:'phrase',text:phrase});notify();}}).catch(error=>{failure=error;}).finally(()=>{finished=true;this.running.delete(messageId);notify();});
  this.running.set(messageId,{abort,work});
  try{while(!detached){const value=queue.shift();if(value){yield value;continue;}if(finished){if(failure)throw failure;return;}await new Promise<void>(r=>{notify=r;});}}
  finally{signal?.removeEventListener('abort',detach);detach();}
 }
 private async perform(id:string,text:string,shutdown:AbortSignal,cancelledBeforeSend:()=>boolean,phrase:(text:string)=>void){
  const {store,seal,bindingId}=this.options;let submitted=false;let safeCode='transport_error';let definite=false;
  try{
   const parser=await import(pathToFileURL(resolve('app/stream.mjs')).href) as {phrasesFromStream:(body:ReadableStream<Uint8Array>|null)=>AsyncIterable<string>};
   if(cancelledBeforeSend()||shutdown.aborted)throw new Error('cancelled_before_send');
   submitted=true;
   const response=await this.fetchImpl('https://api.kindroid.ai/v1/send-message',{method:'POST',redirect:'error',headers:{authorization:`Bearer ${this.options.apiKey}`,'content-type':'application/json'},body:JSON.stringify({ai_id:this.options.kinId,message:text,stream:true}),signal:AbortSignal.any([shutdown,AbortSignal.timeout(120_000)])});
   if(!response.ok){safeCode=response.status===429?'rate_limited':response.status===403?'subscription':response.status===401?'authentication':'upstream_error';definite=[401,403,429].includes(response.status);await response.body?.cancel();throw new Error('upstream_rejected');}
   safeCode='stream_error';
   for await(const fragment of parser.phrasesFromStream(response.body)){
    await store.mutate<DirectTurn>('turns',id,row=>{assert(row.state==='running','turn_unavailable');assert(row.characters+fragment.length<=50_000,'reply_too_large');const previous=row.reply?seal.open(row.reply,fieldAad(id,'reply')):'';row.reply=seal.seal(previous?`${previous} ${fragment}`:fragment,fieldAad(id,'reply'));row.characters+=fragment.length;return row;});
    phrase(fragment);
   }
   await this.finish(id,'complete');
  }catch{
   const state=!submitted?'cancelled':definite?'error':'uncertain';
   await this.finish(id,state,safeCode);throw new KindroidTurnError(safeCode);
  }
 }
 private async finish(id:string,state:DirectTurn['state'],code?:string){
  await this.options.store.transaction([{collection:'bindings',id:this.options.bindingId},{collection:'turns',id}],tx=>{
   const row=tx.get<DirectTurn>('turns',id);assert(row?.state==='running','turn_unavailable');row.state=state;row.endedAt=this.now();row.errorCode=code;tx.put('turns',row);
   if(state!=='uncertain'){const b=tx.get<Binding>('bindings',this.options.bindingId);if(b?.kindroidBlockedTurnId===id){delete b.kindroidBlockedTurnId;tx.put('bindings',b);}}
  });
 }
 async recover(){for(const row of await this.options.store.list<DirectTurn>('turns'))if(row.transport==='direct-demo'&&row.bindingId===this.options.bindingId&&row.state==='running')await this.finish(row.id,'uncertain','restart_requires_reconciliation');}
 async close(){this.closing=true;const pending=[...this.running.values()];for(const p of pending)p.abort.abort();await Promise.all(pending.map(p=>p.work));}
}
