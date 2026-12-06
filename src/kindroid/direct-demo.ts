import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {Store,RecordValue,RecordKey} from '../store.js';
import type {Binding,CallRecord,VoiceMode} from '../models.js';
import {Sealer,fieldAad} from '../seal.js';
import {KindroidTurnError,type TurnOutput} from './turns.js';

export interface DirectTurn extends RecordValue {
 id:string;bindingId:string;purpose:'message'|'call';callId?:string;playbackCancelled?:boolean;transport:'direct-demo';state:'running'|'complete'|'uncertain'|'error'|'cancelled';
 createdAt:number;expiresAt:number;requestDigest:string;reply?:string;characters:number;endedAt?:number;errorCode?:string;
}
export interface DirectDemoOptions {store:Store;seal:Sealer;bindingId:string;kinId:string;apiKey:string;fetch?:typeof fetch;now?:()=>number;}
const assert:(ok:unknown,code:string)=>asserts ok=(ok,code)=>{if(!ok)throw new KindroidTurnError(code);};
const budgetSchema=z.object({minuteStartedAt:z.number().int().nonnegative().safe(),minuteCount:z.number().int().min(0).max(6),dayStartedAt:z.number().int().nonnegative().safe(),dayCount:z.number().int().min(0).max(60)}).strict();
/** Only the owner's explicitly shared test Kin uses this server-held account key. */
export class DirectDemoTransport {
 private readonly now:()=>number;private readonly fetchImpl:typeof fetch;
 private readonly running=new Map<string,{abort:AbortController;work:Promise<void>;detach:()=>void;callId?:string}>();private closing=false;
 private readonly admissions=new Set<Promise<void>>();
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
 handles(bindingId:string){return bindingId===this.options.bindingId;}
 async isReady(bindingId:string){const b=await this.options.store.get<Binding>('bindings',bindingId);return !this.closing&&this.handles(bindingId)&&b?.kind==='shared-demo'&&['setup','ready'].includes(b.status)&&b.kinId===this.options.kinId&&!b.kindroidBlockedTurnId&&!b.activeCallId;}
 async messageResult(bindingId:string,messageId:string):Promise<{state:'complete';text:string}|{state:'pending'|'uncertain'|'failed';code?:string}|undefined>{
  assert(bindingId===this.options.bindingId,'message_conflict');z.string().uuid().parse(messageId);
  const row=await this.options.store.get<DirectTurn>('turns',messageId);if(!row)return;
  assert(row.bindingId===bindingId&&row.transport==='direct-demo'&&row.purpose==='message','message_conflict');
  if(row.state==='complete'){assert(row.reply,'message_result_missing');return {state:'complete',text:this.options.seal.open(row.reply,fieldAad(row.id,'reply'))};}
  return {state:row.state==='running'?'pending':row.state==='uncertain'?'uncertain':'failed',code:row.errorCode};
 }
 async *streamMessage(bindingId:string,messageId:string,text:string,signal?:AbortSignal):AsyncIterable<TurnOutput>{
  yield* this.execute(bindingId,messageId,text,signal);
 }
 async *stream(bindingId:string,callId:string,text:string,voice:VoiceMode,signal?:AbortSignal):AsyncIterable<TurnOutput>{
  assert(voice==='connector','native_voice_unavailable');
  yield* this.streamCallTurn(bindingId,callId,randomUUID(),text,signal);
 }
 /** A caller with durable utterance IDs can replay safely without another provider send. */
 async *streamCallTurn(bindingId:string,callId:string,turnId:string,text:string,signal?:AbortSignal):AsyncIterable<TurnOutput>{
  z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).parse(callId);
  // A barge-in detaches playback while the prior send drains to a known outcome.
  const binding=await this.options.store.get<Binding>('bindings',bindingId);
  const prior=binding?.kindroidBlockedTurnId?this.running.get(binding.kindroidBlockedTurnId):undefined;
  if(prior?.callId===callId&&binding?.kindroidBlockedTurnId!==turnId){
   if(signal){await new Promise<void>((resolve,reject)=>{const stop=()=>{signal.removeEventListener('abort',stop);reject(new KindroidTurnError('turn_cancelled'));};if(signal.aborted){stop();return;}signal.addEventListener('abort',stop,{once:true});void prior.work.then(()=>{signal.removeEventListener('abort',stop);resolve();},error=>{signal.removeEventListener('abort',stop);reject(error);});});}
   else await prior.work;
  }
  yield* this.execute(bindingId,turnId,text,signal,callId);
 }
 private keys(id:string,callId?:string):RecordKey[]{return [{collection:'bindings',id:this.options.bindingId},{collection:'turns',id},...(callId?[{collection:'calls' as const,id:callId}]:[])];}
 private validCall(binding:Binding,call:CallRecord|undefined,callId:string){return binding.status==='ready'&&binding.activeCallId===callId&&call?.bindingId===binding.id&&!call.terminal&&['accepted','active'].includes(call.state)&&call.expiresAt>this.now();}
 private charge(binding:Binding){
  const now=this.now();assert(Number.isSafeInteger(now)&&now>=0,'demo_budget_invalid');
  const parsed=budgetSchema.safeParse(binding.demoProviderBudget??{minuteStartedAt:now,minuteCount:0,dayStartedAt:now,dayCount:0});assert(parsed.success,'demo_budget_invalid');
  const budget=parsed.data;
  // A backwards wall clock never renews a window or refunds a submitted attempt.
  if(now-budget.minuteStartedAt>=60_000){budget.minuteStartedAt=now;budget.minuteCount=0;}
  if(now-budget.dayStartedAt>=86_400_000){budget.dayStartedAt=now;budget.dayCount=0;}
  assert(budget.minuteCount<6&&budget.dayCount<60,'rate_limited');budget.minuteCount++;budget.dayCount++;binding.demoProviderBudget=budget;
 }
 private async *execute(bindingId:string,messageId:string,text:string,signal?:AbortSignal,callId?:string):AsyncIterable<TurnOutput>{
  assert(!this.closing&&bindingId===this.options.bindingId,'demo_unavailable');z.string().uuid().parse(messageId);z.string().trim().min(1).max(callId?8000:4000).parse(text);signal?.throwIfAborted();
  const {store,seal}=this.options;const digest=seal.digest(text,'turn-input');
  let resolveAdmission!:()=>void;const admission=new Promise<void>(resolve=>{resolveAdmission=resolve;});this.admissions.add(admission);
  const admitted=()=>{this.admissions.delete(admission);resolveAdmission();};
  try{await store.transaction(this.keys(messageId,callId),tx=>{
   const existing=tx.get<DirectTurn>('turns',messageId);
   if(existing){assert(existing.bindingId===bindingId&&existing.transport==='direct-demo'&&existing.requestDigest===digest&&existing.callId===callId&&existing.purpose===(callId?'call':'message'),'message_conflict');throw new KindroidTurnError(existing.state==='complete'?'message_already_processed':'message_requires_reconciliation');}
   const binding=tx.get<Binding>('bindings',bindingId);assert(binding?.kind==='shared-demo'&&['setup','ready'].includes(binding.status)&&binding.kinId===this.options.kinId,'demo_unavailable');assert(!binding.kindroidBlockedTurnId,'turn_requires_reconciliation');
   let expiresAt=this.now()+120_000;
   if(callId){const call=tx.get<CallRecord>('calls',callId);assert(this.validCall(binding,call,callId),'call_unavailable');assert(!call!.kindroidTurnId,'turn_in_progress');call!.kindroidTurnId=messageId;expiresAt=Math.min(expiresAt,call!.expiresAt);tx.put('calls',call!);}
   else assert(!binding.activeCallId,'call_in_progress');
   this.charge(binding);
   binding.kindroidBlockedTurnId=messageId;tx.put('bindings',binding);tx.put<DirectTurn>('turns',{id:messageId,bindingId,purpose:callId?'call':'message',...(callId?{callId}:{}),transport:'direct-demo',state:'running',createdAt:this.now(),expiresAt,requestDigest:digest,characters:0});
  });}catch(error){admitted();throw error;}
  if(this.closing){try{await this.finish(messageId,'cancelled','service_closing');}finally{admitted();}throw new KindroidTurnError('service_closing');}
  const queue:TurnOutput[]=[];let notify=()=>{};let finished=false;let detached=false;let failure:unknown;
  const detach=()=>{detached=true;queue.length=0;notify();};signal?.addEventListener('abort',detach,{once:true});if(signal?.aborted)detach();
  const abort=new AbortController();
  const work=this.perform(messageId,text,abort.signal,()=>detached||signal?.aborted===true,phrase=>{if(!detached){assert(queue.length<256,'consumer_backpressure');queue.push({type:'phrase',text:phrase});notify();}}).catch(error=>{failure=error;}).finally(()=>{finished=true;this.running.delete(messageId);notify();});
  this.running.set(messageId,{abort,work,detach,callId});
  admitted();
  try{while(!detached){const value=queue.shift();if(value){yield value;continue;}if(finished){if(failure)throw failure;return;}await new Promise<void>(r=>{notify=r;});}}
  finally{signal?.removeEventListener('abort',detach);detach();}
 }
 private async perform(id:string,text:string,shutdown:AbortSignal,cancelledBeforeSend:()=>boolean,phrase:(text:string)=>void){
  const {store,seal,bindingId}=this.options;let submitted=false;let safeCode='transport_error';let definite=false;
  try{
   const parser=await import(pathToFileURL(resolve('app/stream.mjs')).href) as {phrasesFromStream:(body:ReadableStream<Uint8Array>|null)=>AsyncIterable<string>};
   if(cancelledBeforeSend()||shutdown.aborted)throw new Error('cancelled_before_send');
   const turn=await store.get<DirectTurn>('turns',id);assert(turn?.state==='running'&&!turn.playbackCancelled&&turn.expiresAt>this.now(),'turn_unavailable');
   const binding=await store.get<Binding>('bindings',bindingId);assert(binding?.kind==='shared-demo'&&['setup','ready'].includes(binding.status)&&binding.kindroidBlockedTurnId===id,'demo_unavailable');
   if(turn.callId)assert(this.validCall(binding,await store.get<CallRecord>('calls',turn.callId),turn.callId),'call_unavailable');
   // Recheck cancellation after the asynchronous durable-state reads.
   if(cancelledBeforeSend()||shutdown.aborted||turn.expiresAt<=this.now())throw new Error('cancelled_before_send');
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
  const known=await this.options.store.get<DirectTurn>('turns',id);assert(known?.transport==='direct-demo'&&known.bindingId===this.options.bindingId,'turn_unavailable');
  await this.options.store.transaction(this.keys(id,known.callId),tx=>{
   const row=tx.get<DirectTurn>('turns',id);assert(row?.state==='running','turn_unavailable');row.state=state;row.endedAt=this.now();row.errorCode=code;tx.put('turns',row);
   // The shared demo talks to one owner test Kin, so a possible duplicate Kin message costs
   // little, while a binding-wide hold silenced iMessage, calls and browser chat for every
   // visitor until an operator acted. The uncertain turn row stays as the audit record.
   {const b=tx.get<Binding>('bindings',this.options.bindingId);if(b?.kindroidBlockedTurnId===id){delete b.kindroidBlockedTurnId;tx.put('bindings',b);}if(row.callId){const call=tx.get<CallRecord>('calls',row.callId);if(call?.kindroidTurnId===id){delete call.kindroidTurnId;tx.put('calls',call);}}}
  });
 }
 /** Stop playback immediately; draining a submitted provider request prevents uncertain retries. */
 async cancelCall(callId:string){
  for(const pending of this.running.values())if(pending.callId===callId)pending.detach();
  const call=await this.options.store.get<CallRecord>('calls',callId);if(call?.bindingId!==this.options.bindingId||!call.kindroidTurnId)return;
  const id=call.kindroidTurnId;
  await this.options.store.transaction(this.keys(id,callId),tx=>{const row=tx.get<DirectTurn>('turns',id);if(row?.transport==='direct-demo'&&row.callId===callId&&row.state==='running'){row.playbackCancelled=true;tx.put('turns',row);}});
 }
 async recover(){
  for(const row of await this.options.store.list<DirectTurn>('turns'))if(row.transport==='direct-demo'&&row.bindingId===this.options.bindingId&&row.state==='running')await this.finish(row.id,'uncertain','restart_requires_reconciliation');
  // Release a block left by an earlier release on a turn that is no longer running.
  const b=await this.options.store.get<Binding>('bindings',this.options.bindingId);const blocked=b?.kindroidBlockedTurnId;if(!blocked)return;
  await this.options.store.transaction([{collection:'bindings',id:this.options.bindingId},{collection:'turns',id:blocked}],tx=>{
   const binding=tx.get<Binding>('bindings',this.options.bindingId);const row=tx.get<DirectTurn>('turns',blocked);
   if(binding?.kindroidBlockedTurnId===blocked&&row?.transport==='direct-demo'&&row.state!=='running'){delete binding.kindroidBlockedTurnId;tx.put('bindings',binding);}
  });
 }
 async close(){this.closing=true;await Promise.all([...this.admissions]);const pending=[...this.running.values()];for(const p of pending){p.detach();p.abort.abort();}await Promise.all(pending.map(p=>p.work));}
}
