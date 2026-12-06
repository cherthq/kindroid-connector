import { randomUUID } from 'node:crypto';
import type { Binding, CallRecord } from './models.js';
import type { Store, RecordValue } from './store.js';
import { Sealer, fieldAad } from './seal.js';
import type { SetupService } from './setup.js';
import type { TurnRecord } from './kindroid/turns.js';
import type {ConversationTransport} from './kindroid/demo-bridge.js';
import type { Logger } from './log.js';
import {ChertError} from './chert/control.js';

export interface MessageJob extends RecordValue {
 id:string;bindingId:string;generation:number;inboundId:string;cursor:string;
 text:string;reply?:string;outboundId?:string;state:'queued'|'sending'|'sent'|'failed'|'uncertain'|'delivery_uncertain'|'skipped';createdAt:number;
 resolution?:{action:'skip'|'confirm-delivered';at:number};
}
/** One durable job per binding. Kin sends and Chert replies both keep stable replay keys. */
export class Messages {
 private stopped=false;
 private active=new Map<string,{abort:AbortController;work:Promise<void>}>();
 constructor(private store:Store,private seal:Sealer,private setup:Pick<SetupService,'control'|'token'>,private turns:ConversationTransport,private log:Logger,private demoBindingId?:string){}
 private eligible(b:Binding|undefined):b is Binding{if(this.demoBindingId)return !!b&&b.id===this.demoBindingId&&b.kind==='shared-demo'&&b.status==='ready'&&b.messagingEnabled===true&&!!b.scope&&!!b.connection;return !!b&&b.kind!=='shared-demo'&&!!b.grant&&b.messagingEnabled!==false&&['setup','ready'].includes(b.status)&&!!b.pairing?.appInstanceId&&!!b.pairing.webhook;}
 async tick(){
  if(this.stopped)return;
  for(const b of await this.store.list<Binding>('bindings')){
   if(!this.eligible(b)||this.active.has(b.id)||this.active.size>=4)continue;
   const abort=new AbortController();
   const work=this.process(b.id,abort.signal).catch(error=>this.log.warn('message_processing_failed',{binding_id:b.id,error:error instanceof ChertError?(error.code??error.kind):'internal'})).finally(()=>this.active.delete(b.id));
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
   if(this.demoBindingId&&item.state==='cancelled'){await this.skip(job,'guest_session_ended');return;}
   // A photo or sticker without a caption arrives as empty text. It can never become a Kin
   // turn, so a held job would wedge the queue; step past it without contacting Kindroid.
   if(!item.text.trim()){await this.passOver(job,'empty_message');return;}
   if(this.demoBindingId&&item.text.length>4000)job=await this.store.mutate<MessageJob>('messages',job.id,row=>({...row,reply:this.seal.seal('Please send a shorter message (up to 4,000 characters) so Leilani can reply.',fieldAad(row.id,'reply')),state:'sending'}));
  }
  // A demo text held by an earlier release would otherwise keep the shared slot forever.
  if(this.demoBindingId&&job.bindingId===bindingId&&job.generation===b.pairingGeneration&&['failed','delivery_uncertain'].includes(job.state)){await this.skip(job,`held_${job.state}`);return;}
  if(job.bindingId!==bindingId||job.generation!==b.pairingGeneration||['sent','skipped','failed','delivery_uncertain'].includes(job.state))return;
  if(!job.reply){
   let result=await this.turns.messageResult(bindingId,job.id);
   if(!result){
    if(signal.aborted)return;
    if(this.demoBindingId){
     // A queued job may outlive a call or its guest session. Recheck before Kin mutation.
     const page=await this.setup.control.messages(await this.setup.token(bindingId),b.messageCursor);
     const receipt=page.items.find(item=>item.id===job!.inboundId&&item.cursor===job!.cursor);
     if(!receipt)return;
     if(receipt.state==='cancelled'){await this.skip(job,'guest_session_ended');return;}
    }
    try{for await(const _ of this.turns.streamMessage(bindingId,job.id,this.seal.open(job.text,fieldAad(job.id,'text')),signal)){/* reply is sealed by TurnService before completion */}}
    catch{/* inspect durable outcome before deciding whether a retry is safe */}
    result=await this.turns.messageResult(bindingId,job.id);
   }
   if(!result||result.state==='pending')return;
   if(result.state!=='complete'){
    // The shared demo serves every visitor through one job slot; never resend, but end only this text.
    if(this.demoBindingId){await this.skip(job,result.state==='uncertain'?'kin_uncertain':'kin_failed');return;}
    this.log.warn('message_held',{binding_id:bindingId,state:result.state});
    await this.store.mutate<MessageJob>('messages',job.id,row=>({...row,state:result!.state==='uncertain'?'uncertain':'failed'}));
    // Leave the cursor and job in place. An operator must reconcile an ambiguous upstream send.
    return;
   }
   if(!result.text.trim()||result.text.length>4000){
    if(this.demoBindingId){await this.skip(job,'reply_unusable');return;}
    this.log.warn('message_held',{binding_id:bindingId,reason:'reply_unusable'});
    await this.store.mutate<MessageJob>('messages',job.id,row=>({...row,state:'failed'}));return;}
   job=await this.store.mutate<MessageJob>('messages',job.id,row=>({...row,reply:this.seal.seal(result.text,fieldAad(row.id,'reply')),state:'sending'}));
  }
  b=await this.store.get<Binding>('bindings',bindingId);
  if(!this.eligible(b)||b.pairingGeneration!==job.generation||signal.aborted||this.stopped||(await this.store.openCalls<CallRecord>()).some(c=>c.bindingId===bindingId))return;
  const token=await this.setup.token(bindingId);
  b=await this.store.get<Binding>('bindings',bindingId);
  if(!this.eligible(b)||b.pairingGeneration!==job.generation||signal.aborted||this.stopped||(await this.store.openCalls<CallRecord>()).some(c=>c.bindingId===bindingId))return;
  let delivery;
  try{delivery=await this.setup.control.sendMessage(token,this.seal.open(job.reply!,fieldAad(job.id,'reply')),job.inboundId,job.id);}
  catch(error){
   if(this.demoBindingId&&error instanceof ChertError&&error.status===410&&error.code==='kindroid_demo_session_expired'){await this.skip(job,'guest_session_ended');return;}
   // A guest's daily reply limit, a refused guest or spent sponsor credit will not clear on retry;
   // retrying them held every other visitor's text behind this one.
   if(this.demoBindingId&&error instanceof ChertError&&(error.status===402||(error.status===429&&error.code==='kindroid_demo_limit')||(error.status===403&&error.code==='kindroid_demo_invalid'))){await this.skip(job,error.code??'chert_refused');return;}
   throw error;}
  if(delivery.state!=='sent'){
    await this.store.mutate<MessageJob>('messages',job.id,row=>({...row,outboundId:delivery.id,state:delivery.state==='unknown'?'delivery_uncertain':delivery.state==='cancelled'?'failed':'sending'}));
    if(delivery.state==='unknown'||delivery.state==='cancelled'){
     // On the demo the receipt id is kept for audit and the slot moves on; nothing is resent.
     if(this.demoBindingId){await this.skip({...job,outboundId:delivery.id},`delivery_${delivery.state}`);return;}
     this.log.warn('message_held',{binding_id:bindingId,state:`delivery_${delivery.state}`});
    }
    return;
  }
  await this.store.transaction([{collection:'bindings',id:bindingId},{collection:'messages',id:job.id},{collection:'turns',id:job.id}],tx=>{
   const current=tx.get<Binding>('bindings',bindingId);const row=tx.get<MessageJob>('messages',job!.id)!;
   row.state='sent';row.text='';delete row.reply;tx.put('messages',row);
   const turn=tx.get<TurnRecord>('turns',row.id);
   if(turn?.purpose==='message'&&turn.bindingId===bindingId&&(turn.generation===row.generation||(turn.transport==='direct-demo'&&current?.kind==='shared-demo'&&current.id===this.demoBindingId))){delete turn.reply;tx.put('turns',turn);}
   if(current?.pendingMessageId===row.id&&current.pairingGeneration===row.generation){current.messageCursor=row.cursor;delete current.pendingMessageId;tx.put('bindings',current);}
  });
 }
 private async skip(job:MessageJob,reason:string){
  await this.store.transaction([{collection:'bindings',id:job.bindingId},{collection:'messages',id:job.id},{collection:'turns',id:job.id}],tx=>{
   const b=tx.get<Binding>('bindings',job.bindingId);const row=tx.get<MessageJob>('messages',job.id);
   if(!b||!row||b.id!==this.demoBindingId||b.kind!=='shared-demo'||b.pendingMessageId!==row.id||b.pairingGeneration!==row.generation)return;
   row.state='skipped';row.text='';delete row.reply;row.resolution={action:'skip',at:Date.now()};row.reason=reason;if(job.outboundId)row.outboundId=job.outboundId;tx.put('messages',row);
   const turn=tx.get<TurnRecord>('turns',row.id);if(turn?.bindingId===b.id&&turn.transport==='direct-demo'&&turn.state==='complete'){delete turn.reply;tx.put('turns',turn);}
   b.messageCursor=row.cursor;delete b.pendingMessageId;tx.put('bindings',b);
  });
  this.log.info('message_skipped',{binding_id:job.bindingId,reason});
 }
 /** Steps past a job that never reached the Kin. Safe for any binding: there is nothing to resend. */
 private async passOver(job:MessageJob,reason:string){
  await this.store.transaction([{collection:'bindings',id:job.bindingId},{collection:'messages',id:job.id},{collection:'turns',id:job.id}],tx=>{
   const b=tx.get<Binding>('bindings',job.bindingId);const row=tx.get<MessageJob>('messages',job.id);
   if(!b||!row||b.pendingMessageId!==row.id||b.pairingGeneration!==row.generation||row.state!=='queued'||row.reply||tx.get<TurnRecord>('turns',row.id))return;
   row.state='skipped';row.text='';row.resolution={action:'skip',at:Date.now()};row.reason=reason;tx.put('messages',row);
   b.messageCursor=row.cursor;delete b.pendingMessageId;tx.put('bindings',b);
  });
  this.log.info('message_skipped',{binding_id:job.bindingId,reason});
 }

}
