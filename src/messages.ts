import { randomUUID } from 'node:crypto';
import type { Binding, CallRecord } from './models.js';
import type { Store, RecordValue } from './store.js';
import { Sealer, fieldAad } from './seal.js';
import type { SetupService } from './setup.js';
import type { TurnService, TurnRecord } from './kindroid/turns.js';
import type { Logger } from './log.js';

export interface MessageJob extends RecordValue {
 id:string;bindingId:string;generation:number;inboundId:string;cursor:string;
 text:string;reply?:string;outboundId?:string;state:'queued'|'sending'|'sent'|'failed'|'uncertain'|'delivery_uncertain'|'skipped';createdAt:number;
 resolution?:{action:'skip'|'confirm-delivered';at:number};
}
/** One durable job per binding. Kin sends and Chert replies both keep stable replay keys. */
export class Messages {
 private stopped=false;
 private active=new Map<string,{abort:AbortController;work:Promise<void>}>();
 constructor(private store:Store,private seal:Sealer,private setup:SetupService,private turns:TurnService,private log:Logger){}
 private eligible(b:Binding|undefined):b is Binding{return !!b&&!!b.grant&&b.messagingEnabled!==false&&['setup','ready'].includes(b.status)&&!!b.pairing?.appInstanceId&&!!b.pairing.webhook;}
 async tick(){
  if(this.stopped)return;
  for(const b of await this.store.list<Binding>('bindings')){
   if(!this.eligible(b)||this.active.has(b.id)||this.active.size>=4)continue;
   const abort=new AbortController();
   const work=this.process(b.id,abort.signal).catch(()=>this.log.warn('message_processing_failed',{binding_id:b.id})).finally(()=>this.active.delete(b.id));
   this.active.set(b.id,{abort,work});
  }
 }
 async stop(){this.stopped=true;for(const a of this.active.values())a.abort.abort();await Promise.allSettled([...this.active.values()].map(a=>a.work));}
 async disconnect(id:string){const active=this.active.get(id);active?.abort.abort();await active?.work;}
 /** Exposed for deterministic worker tests; normal scheduling uses tick(). */
 async process(bindingId:string,signal:AbortSignal){
  if(this.stopped||signal.aborted)return;
  let b=await this.store.get<Binding>('bindings',bindingId);
  if(!this.eligible(b)||(await this.store.openCalls<CallRecord>()).some(c=>c.bindingId===bindingId))return;
  let job=b.pendingMessageId?await this.store.get<MessageJob>('messages',b.pendingMessageId):undefined;
  if(!job){
   if(b.kindroidBlockedTurnId)return;
   const page=await this.setup.control.messages(await this.setup.token(bindingId),b.messageCursor);
   const item=page.items[0];if(!item)return;
   const id=randomUUID();const row:MessageJob={id,bindingId,generation:b.pairingGeneration,inboundId:item.id,cursor:item.cursor,text:this.seal.seal(item.text,fieldAad(id,'text')),state:'queued',createdAt:Date.now()};
   job=await this.store.transaction([{collection:'bindings',id:bindingId},{collection:'messages',id}],tx=>{
    const current=tx.get<Binding>('bindings',bindingId);
    if(!this.eligible(current)||current.pairingGeneration!==row.generation||current.pendingMessageId||signal.aborted)return undefined;
    current.pendingMessageId=id;tx.put('bindings',current);tx.put('messages',row);return row;
   });
   if(!job)return;
  }
  if(job.bindingId!==bindingId||job.generation!==b.pairingGeneration||['sent','skipped','failed','delivery_uncertain'].includes(job.state))return;
  if(!job.reply){
   let result=await this.turns.messageResult(bindingId,job.id);
   if(!result){
    if(signal.aborted)return;
    try{for await(const _ of this.turns.streamMessage(bindingId,job.id,this.seal.open(job.text,fieldAad(job.id,'text')),signal)){/* reply is sealed by TurnService before completion */}}
    catch{/* inspect durable outcome before deciding whether a retry is safe */}
    result=await this.turns.messageResult(bindingId,job.id);
   }
   if(!result||result.state==='pending')return;
   if(result.state!=='complete'){
    await this.store.mutate<MessageJob>('messages',job.id,row=>({...row,state:result!.state==='uncertain'?'uncertain':'failed'}));
    // Leave the cursor and job in place. An operator must reconcile an ambiguous upstream send.
    return;
   }
   if(!result.text.trim()||result.text.length>4000){await this.store.mutate<MessageJob>('messages',job.id,row=>({...row,state:'failed'}));return;}
   job=await this.store.mutate<MessageJob>('messages',job.id,row=>({...row,reply:this.seal.seal(result.text,fieldAad(row.id,'reply')),state:'sending'}));
  }
  b=await this.store.get<Binding>('bindings',bindingId);
  if(!this.eligible(b)||b.pairingGeneration!==job.generation||signal.aborted||this.stopped||(await this.store.openCalls<CallRecord>()).some(c=>c.bindingId===bindingId))return;
  const token=await this.setup.token(bindingId);
  b=await this.store.get<Binding>('bindings',bindingId);
  if(!this.eligible(b)||b.pairingGeneration!==job.generation||signal.aborted||this.stopped||(await this.store.openCalls<CallRecord>()).some(c=>c.bindingId===bindingId))return;
  const delivery=await this.setup.control.sendMessage(token,this.seal.open(job.reply!,fieldAad(job.id,'reply')),job.inboundId,job.id);
  if(delivery.state!=='sent'){
    await this.store.mutate<MessageJob>('messages',job.id,row=>({...row,outboundId:delivery.id,state:delivery.state==='unknown'?'delivery_uncertain':delivery.state==='cancelled'?'failed':'sending'}));
    return;
  }
  await this.store.transaction([{collection:'bindings',id:bindingId},{collection:'messages',id:job.id},{collection:'turns',id:job.id}],tx=>{
   const current=tx.get<Binding>('bindings',bindingId);const row=tx.get<MessageJob>('messages',job!.id)!;
   row.state='sent';row.text='';delete row.reply;tx.put('messages',row);
   const turn=tx.get<TurnRecord>('turns',row.id);
   if(turn?.purpose==='message'&&turn.bindingId===bindingId&&turn.generation===row.generation){delete turn.reply;tx.put('turns',turn);}
   if(current?.pendingMessageId===row.id&&current.pairingGeneration===row.generation){current.messageCursor=row.cursor;delete current.pendingMessageId;tx.put('bindings',current);}
  });
 }
}
