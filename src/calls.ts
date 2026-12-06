import {callsAllowed} from './access.js';
import {randomUUID} from 'node:crypto';
import {Budget,systemClock,acceptFor,declineFor,rebaseDecision,scopeOf,sameScope,type Incoming,type Decision,type Receipt,type Lifecycle,type Cancel} from './chert/protocol.js';
import type {RelayHandler} from './chert/relay.js';
import {ChertError,type CallReadiness} from './chert/control.js';
import {Serial,type Store} from './store.js';
import {Sealer,fieldAad} from './seal.js';
import type {Binding,CallRecord} from './models.js';
import type {SetupService} from './setup.js';
import type {Logger} from './log.js';
import {identities,type MediaRooms,type PreparedRoom} from './media/rooms.js';
import type {VoiceRunner,VoiceCall} from './voice/session.js';
import type {ConversationTransport} from './kindroid/demo-bridge.js';
export interface CallsConfig{enabled:boolean;pilotProjects:ReadonlySet<string>;outboundEnabled:boolean;maxSeconds:number|null;observeGraceMs?:number;demo?:{bindingId:string;authorize:(binding:Binding,incoming:Incoming)=>Promise<{expiresAt:number}>;authorizeActive:(binding:Binding,callId:string)=>Promise<{expiresAt:number}>};}
const transient=(e:unknown)=>e instanceof ChertError&&['network','server','rate_limited'].includes(e.kind);
export class Calls{
 private offers=new Serial();private updates=new Serial();private handles=new Map<string,VoiceCall>();
 private preparing=new Map<string,Promise<Decision>>();private cleanup=new Map<string,Promise<void>>();private watching=new Set<string>();private stopped=false;
 constructor(private store:Store,private setup:Pick<SetupService,'token'|'cleanupCall'|'control'>,private seal:Sealer,private rooms:MediaRooms,private voice:VoiceRunner,private turns:ConversationTransport,private config:CallsConfig,private log:Logger){}
 handler(bindingId:string):RelayHandler{return {incoming:f=>this.incoming(bindingId,f),committed:f=>this.committed(f),lifecycle:f=>this.lifecycle(f),cancel:f=>this.cancel(f)};}
 private async update(id:string,fn:(row:CallRecord)=>void){return this.updates.run(id,async()=>{if(!await this.store.get<CallRecord>('calls',id))return;return this.store.mutate<CallRecord>('calls',id,row=>{fn(row);return row;});});}
 private owns(b:Binding|undefined):b is Binding{return !!b&&(this.config.demo?b.id===this.config.demo.bindingId&&b.kind==='shared-demo':b.kind!=='shared-demo');}
 private allowed(b:Binding|undefined):b is Binding{return this.owns(b)&&callsAllowed(this.config.enabled,this.config.pilotProjects,b.projectId)&&!this.stopped&&b.status==='ready';}
 private async ownsCall(call:CallRecord){return this.owns(await this.store.get<Binding>('bindings',call.bindingId));}
 private async eligible(bindingId:string,f?:Incoming){
  const b=await this.store.get<Binding>('bindings',bindingId);
  if(!this.allowed(b)||b.kindroidBlockedTurnId||!b.scope||!b.kinId)throw new Error('forbidden');
  let guestExpiry:number|undefined;
  if(this.config.demo){
   if(b.id!==this.config.demo.bindingId||b.kind!=='shared-demo'||!f||!sameScope(b.scope,f,false)||!f.media.audio||f.media.video||f.from?.type!=='phone_number')throw new Error('forbidden');
   const authorization=await this.config.demo.authorize(b,f);guestExpiry=authorization.expiresAt;
   if(!Number.isSafeInteger(guestExpiry)||guestExpiry<=Date.now())throw new Error('forbidden');
  }else{
   if(b.kind==='shared-demo'||!b.pairing?.appInstanceId||!b.pairing.webhook)throw new Error('forbidden');
   if(f&&(!sameScope(b.scope,f,false)||f.media.video||f.from?.type!=='phone_number'||this.seal.open(b.phone,fieldAad(b.id,'phone'))!==f.from.value))throw new Error('forbidden');
  }
  const token=await this.setup.token(b.id);const [lines,allowance]=await Promise.all([this.setup.control.lines(token,b.projectId),this.config.demo?Promise.resolve(undefined):this.setup.control.allowance(token,b.projectId)]);
  const line=lines.find(l=>l.id===b.lineId);if(!line||!line.supports_audio||(line.current_call_id&&line.current_call_id!==f?.call_id)||(line.status!=='available'&&line.current_call_id!==f?.call_id))throw new Error('line_unavailable');
  const minutes=allowance?.minutes_left??allowance?.trial_minutes_left;
  if(!this.config.demo&&(!allowance||(allowance.shared!==false&&(typeof minutes!=='number'||minutes<=0))))throw new Error('allowance_exhausted');
  // A demo has no extra connector duration cap: its finite authorized lease
  // and funded allowance still bound every room, token and call.
  const guestSeconds=guestExpiry===undefined?undefined:Math.max(0,Math.floor((guestExpiry-Date.now())/1000));
  const maxSeconds=this.config.maxSeconds??guestSeconds??0;
  const seconds=Math.min(maxSeconds,!this.config.demo&&typeof minutes==='number'?Math.floor(minutes*60):maxSeconds,...(guestSeconds===undefined?[]:[guestSeconds]));
  if(!Number.isSafeInteger(seconds)||seconds<=0)throw new Error('forbidden');return {b,seconds,guestExpiry};
 }
 async incoming(bindingId:string,f:Incoming):Promise<Decision>{return this.offers.run(f.call_id,()=>this.offer(bindingId,f));}
 private async offer(bindingId:string,f:Incoming):Promise<Decision>{
  const prior=await this.store.get<CallRecord>('calls',f.call_id);
  if(prior){const b=await this.store.get<Binding>('bindings',bindingId);
   if(!this.allowed(b))return declineFor(f,'forbidden');
   if(prior.bindingId!==bindingId||prior.requestId!==f.request_id||!sameScope(prior.scope,f,false)||prior.callerDigest!==this.seal.digest(JSON.stringify(f.from),'call-caller')||f.media.video)return declineFor(f,'request_conflict');
   if(this.config.demo){try{const guest=await this.config.demo.authorize(b,f);if(!Number.isSafeInteger(guest.expiresAt)||guest.expiresAt<=Date.now()||prior.expiresAt<=Date.now())return declineFor(f,'forbidden');}catch{return declineFor(f,'forbidden');}}
   const work=this.preparing.get(f.call_id);if(work)return rebaseDecision(await work,f);
   if(prior.decision&&!prior.terminal&&['accepted','active'].includes(prior.state))return rebaseDecision(JSON.parse(this.seal.open(prior.decision,fieldAad(prior.id,'decision'))) as Decision,f);
   return declineFor(f,prior.terminal?'terminal':'cleanup_pending');
  }
  let budget:Budget;try{budget=new Budget(systemClock,f);budget.assert(true);}catch{return declineFor(f,'invalid_deadline');}
  let eligible:Awaited<ReturnType<Calls['eligible']>>;try{eligible=await within(this.eligible(bindingId,f),budget.remaining(true));budget.assert(true);}catch{return declineFor(f,'forbidden');}
  const {b,seconds,guestExpiry}=eligible;const expiry=Math.min(f.resource_expires_at,budget.serverNow()+seconds*1000,guestExpiry??Infinity);
  const row:CallRecord={id:f.call_id,bindingId,requestId:f.request_id,scope:scopeOf(f),createdAt:Date.now(),expiresAt:Math.min(Date.now()+(expiry-budget.serverNow()),guestExpiry??Infinity),state:'claimed',terminal:false,preparing:true,callerDigest:this.seal.digest(JSON.stringify(f.from),'call-caller'),roomName:identities(f.call_id).roomName,direction:'inbound'};
  if(!await this.store.claimCall(row))return declineFor(f,'agent_capacity_exhausted');
  const work=this.prepare(row,b,f,budget,expiry);this.preparing.set(row.id,work);
  try{return await within(work,budget.remaining(true));}catch{await this.end(row.id,'preparation_failed');return declineFor(f,'preparation_failed');}finally{this.preparing.delete(row.id);}
 }
 private startVoice(c:CallRecord,b:Binding,room:PreparedRoom){
  const handle=this.voice.start({callId:c.id,livekitUrl:room.livekitUrl,agentToken:room.agentToken,bridgeIdentity:room.bridgeIdentity,
   voiceChoice:b.voiceChoice,
   greeting:'',
   reply:(text,signal)=>this.turns.stream(b.id,c.id,text,b.voice,signal)});
  this.handles.set(c.id,handle);void handle.ended.then(reason=>this.end(c.id,reason)).catch(()=>this.log.error('call_cleanup_failed',{call_id:c.id}));return handle;
 }
 private async prepare(c:CallRecord,b:Binding,f:Incoming,budget:Budget,expiry:number):Promise<Decision>{
  try{
   await this.update(c.id,row=>{if(row.state!=='claimed')throw new Error('cancelled');row.state='preparing';});budget.assert(true);
   const room=await this.rooms.create({callId:c.id,expiresAt:expiry,serverNow:()=>budget.serverNow()});await this.update(c.id,row=>{row.roomDeleted=false;});
   // Signed media credentials use whole-second expiry. The accepted lease must
   // fit the actual grants, not only the requested room/guest lifetime.
   const acceptedExpiry=Math.min(expiry,room.expiresAt);
   if(!Number.isSafeInteger(room.expiresAt)||acceptedExpiry<=budget.serverNow())throw new Error('media_expired');
   await this.update(c.id,row=>{row.expiresAt=Math.min(row.expiresAt,Date.now()+acceptedExpiry-budget.serverNow());});
   if((await this.store.get<CallRecord>('calls',c.id))?.state!=='preparing')throw new Error('cancelled');
   const handle=this.startVoice(c,b,room);await handle.joined;budget.assert(true);if(acceptedExpiry<=budget.serverNow())throw new Error('media_expired');
   const current=await this.store.get<Binding>('bindings',b.id);if(!this.allowed(current)||current.pairingGeneration!==b.pairingGeneration)throw new Error('revoked');
   if(this.config.demo){const guest=await this.config.demo.authorize(current,f);budget.assert(true);if(!Number.isSafeInteger(guest.expiresAt)||guest.expiresAt<c.expiresAt||c.expiresAt<=Date.now())throw new Error('revoked');}
   if(acceptedExpiry<=budget.serverNow())throw new Error('media_expired');
   const decision=acceptFor(f,{livekitUrl:room.livekitUrl,participantToken:room.participantToken,remoteParticipantIdentity:room.agentIdentity,sessionExpiresAt:acceptedExpiry});
   await this.update(c.id,row=>{if(row.state!=='preparing')throw new Error('cancelled');row.state='accepted';row.decision=this.seal.seal(JSON.stringify(decision),fieldAad(c.id,'decision'));});
   this.watch(c.id);return decision;
  }catch{await this.end(c.id,'preparation_failed');return declineFor(f,'preparation_failed');}
  finally{const latest=await this.update(c.id,row=>{row.preparing=false;});if(latest?.state==='cleanup')await this.end(c.id,latest.reason??'cleanup_retry');}
 }
 async committed(f:Receipt){const c=await this.store.get<CallRecord>('calls',f.call_id);if(c&&c.requestId===f.request_id&&sameScope(c.scope,f,false)&&f.action==='decline')await this.end(c.id,'declined');}
 async lifecycle(f:Lifecycle){const c=await this.store.get<CallRecord>('calls',f.call_id);if(c&&c.requestId===f.request_id&&sameScope(c.scope,f,false)&&['ended','failed'].includes(f.transition))await this.end(c.id,f.transition);}
 async cancel(f:Cancel){
  const c=await this.store.get<CallRecord>('calls',f.call_id);if(c){if(await this.ownsCall(c)&&c.requestId===f.request_id&&sameScope(c.scope,f,false))await this.end(c.id,f.reason);return;}
  const b=(await this.store.list<Binding>('bindings')).find(row=>this.owns(row)&&row.scope&&sameScope(row.scope,f,false));if(!b)return;
  await this.store.claimCall<CallRecord>({id:f.call_id,bindingId:b.id,requestId:f.request_id,scope:scopeOf(f),createdAt:Date.now(),expiresAt:Date.now(),state:'ended',terminal:true,roomName:'',reason:f.reason,endedAt:Date.now(),callerDigest:'',direction:'inbound'});
  const latest=await this.store.get<CallRecord>('calls',f.call_id);if(latest&&!latest.terminal&&latest.requestId===f.request_id&&sameScope(latest.scope,f,false))await this.end(latest.id,f.reason);
 }
 private watch(id:string){if(this.watching.has(id))return;this.watching.add(id);void this.observe(id).catch(()=>this.end(id,'observation_failed')).catch(()=>this.log.error('call_cleanup_failed',{call_id:id})).finally(()=>this.watching.delete(id));}
 private async observe(id:string){
  const start=Date.now();let greeted=false;let polled=Date.now();let allowanceAt=0;let guestCheckedAt=-Infinity;
  while(!this.stopped){
   const c=await this.store.get<CallRecord>('calls',id);if(!c||c.terminal||c.state==='cleanup')return;
   const b=await this.store.get<Binding>('bindings',c.bindingId);if(!this.allowed(b)||Date.now()>=c.expiresAt){await this.end(id,'limit_or_revocation');return;}
   if(this.config.demo&&Date.now()-guestCheckedAt>=5000){
    try{
     // A live guest grant is independent of the sponsor's still-valid binding.
     const guest=await within(this.config.demo.authorizeActive(b,id),Math.min(5000,Math.max(1,c.expiresAt-Date.now())));
     if(!Number.isSafeInteger(guest.expiresAt)||guest.expiresAt<=Date.now())throw new Error('guest_revoked');
     if(guest.expiresAt<c.expiresAt)await this.update(id,row=>{row.expiresAt=Math.min(row.expiresAt,guest.expiresAt);});
     guestCheckedAt=Date.now();
    }catch{await this.end(id,'guest_revoked');return;}
   }
   let readiness:CallReadiness='waiting';
   try{const token=await this.setup.token(b.id);
    if(!this.config.demo&&Date.now()-allowanceAt>5000){const allowance=await this.setup.control.allowance(token,b.projectId);allowanceAt=Date.now();const minutes=allowance?.minutes_left??allowance?.trial_minutes_left;if(!allowance||(allowance.shared!==false&&(typeof minutes!=='number'||minutes<=0))){await this.end(id,'allowance_exhausted');return;}}
    const remote=typeof c.chertCallId==='string'?c.chertCallId:c.id;
    readiness=await this.setup.control.callReadiness(token,b.projectId,b.lineId,remote);polled=Date.now();
   }catch(e){if(!transient(e)||Date.now()-polled>(this.config.observeGraceMs??10_000))throw e;}
   if(readiness==='terminal'){await this.end(id,'chert_ended');return;}
   if(!greeted&&readiness==='ready'){const handle=this.handles.get(id);if(!handle)throw new Error('voice_missing');handle.greet();greeted=true;await this.update(id,row=>{if(row.state==='accepted')row.state='active';});}
   if(!greeted&&Date.now()-start>(c.direction==='outbound'?60_000:15_000)){await this.end(id,'connection_timeout');return;}
   await new Promise(r=>setTimeout(r,1000));
  }
 }
 async requestCallback(bindingId:string,requestId:string=randomUUID()):Promise<{status:string;request_id:string;call_id?:string}>{
  if(this.config.demo||!this.config.outboundEnabled)throw new Error('outbound_disabled');
  return this.offers.run(requestId,async()=>{
   if(!this.allowed(await this.store.get<Binding>('bindings',bindingId)))throw new Error('forbidden');
   const existing=await this.store.get<CallRecord>('calls',requestId);if(existing){if(existing.bindingId!==bindingId||existing.direction!=='outbound')throw new Error('request_conflict');return {status:existing.state,request_id:requestId,...(typeof existing.chertCallId==='string'?{call_id:existing.chertCallId}:{})};}
   const {b,seconds}=await this.eligible(bindingId);const policy=await this.setup.control.policy(await this.setup.token(b.id));if(!policy.enabled)throw new Error('outbound_disabled');
   const row:CallRecord={id:requestId,bindingId,requestId,scope:b.scope!,createdAt:Date.now(),expiresAt:Date.now()+seconds*1000,state:'claimed',terminal:false,roomName:identities(requestId).roomName,callerDigest:b.ownerDigest,direction:'outbound',preparing:true};
   if(!await this.store.claimCall(row))throw new Error('line_busy');
   void this.prepareOutbound(row,b).catch(()=>this.log.error('callback_prepare_failed',{call_id:row.id}));
   return {status:'preparing',request_id:requestId};
  });
 }
 private async prepareOutbound(c:CallRecord,b:Binding){
  try{
   await this.update(c.id,row=>{if(row.state!=='claimed')throw new Error('cancelled');row.state='preparing';});
   const room=await this.rooms.create({callId:c.id,expiresAt:c.expiresAt});await this.update(c.id,row=>{row.roomDeleted=false;});
   if(!Number.isSafeInteger(room.expiresAt)||room.expiresAt<=Date.now())throw new Error('media_expired');
   await this.update(c.id,row=>{row.expiresAt=Math.min(row.expiresAt,room.expiresAt);});
   if((await this.store.get<CallRecord>('calls',c.id))?.state!=='preparing')throw new Error('cancelled');
   const handle=this.startVoice(c,b,room);await handle.joined;
   const fresh=await this.store.get<Binding>('bindings',b.id);if(!this.allowed(fresh)||fresh.pairingGeneration!==b.pairingGeneration)throw new Error('revoked');
   const token=await this.setup.token(b.id);const current=await this.store.get<CallRecord>('calls',c.id);if(current?.state!=='preparing')throw new Error('cancelled');
   if(!this.allowed(await this.store.get<Binding>('bindings',b.id)))throw new Error('revoked');
   if(current.expiresAt<=Date.now())throw new Error('media_expired');
   await this.update(c.id,row=>{row.dialSubmitted=true;});
   const result=await this.setup.control.callback(token,{request_id:c.requestId,binding_id:b.scope!.binding_id,pairing_generation:b.pairingGeneration,livekit_url:room.livekitUrl,participant_token:room.participantToken,remote_participant_identity:room.agentIdentity});
   if(result.call_id){await this.update(c.id,row=>{row.chertCallId=result.call_id;if(row.state==='preparing')row.state='accepted';});this.watch(c.id);}
   else if(['failed','rejected','denied','cancelled'].includes(result.status)){await this.update(c.id,row=>{row.chertEnded=true;});await this.end(c.id,result.reason??'callback_rejected');}
   else await this.update(c.id,row=>{row.dialUncertain=true;});
  }catch(error){
   const latest=await this.store.get<CallRecord>('calls',c.id);
   if(latest?.dialSubmitted&&(!(error instanceof ChertError)||error.ambiguous)){await this.update(c.id,row=>{row.dialUncertain=true;});}
   else {await this.update(c.id,row=>{row.chertEnded=true;});await this.end(c.id,'callback_rejected');}
  }finally{const latest=await this.update(c.id,row=>{row.preparing=false;});if(latest?.state==='cleanup')await this.end(c.id,latest.reason??'cleanup_retry');}
 }
 async end(id:string,reason:string):Promise<void>{
  const owned=await this.store.get<CallRecord>('calls',id);if(!owned||!await this.ownsCall(owned))return;
  await this.update(id,row=>{if(!row.terminal){if(row.state!=='cleanup')row.reason=reason;row.state='cleanup';}});
  const pending=this.cleanup.get(id);if(pending)return pending;const work=this.clean(id);this.cleanup.set(id,work);try{await work;}finally{this.cleanup.delete(id);}
 }
 private async clean(id:string){
  let c=await this.store.get<CallRecord>('calls',id);if(!c||c.terminal)return;
  await this.turns.cancelCall(id);
  const voice=this.handles.get(id);this.handles.delete(id);await voice?.end('call_ended').catch(()=>{});
  if(voice){const metrics=voice.metrics();await this.update(id,row=>{row.metrics=metrics;});this.log.info('call_voice_metrics',{call_id:id,...metrics});}
  if(c.direction==='outbound'&&!c.chertCallId&&!c.dialSubmitted)await this.update(id,row=>{row.chertEnded=true;});
  const remote=typeof c.chertCallId==='string'?c.chertCallId:c.direction==='inbound'?id:undefined;
  if(remote&&!c.chertEnded){try{if((await this.setup.cleanupCall(c.bindingId,remote)).terminal)await this.update(id,row=>{row.chertEnded=true;});}catch{this.log.warn('chert_cleanup_pending',{call_id:id});}}
  if(c.roomName&&!c.roomDeleted){try{await this.rooms.delete(c.roomName);await this.update(id,row=>{row.roomDeleted=true;});}catch{this.log.warn('room_cleanup_pending',{call_id:id});}}
  await this.store.transaction([{collection:'bindings',id:c.bindingId},{collection:'calls',id}],tx=>{
   const row=tx.get<CallRecord>('calls',id);if(!row||row.preparing||!row.roomDeleted||!row.chertEnded)return;
   row.state='ended';row.terminal=true;row.endedAt=Date.now();delete row.decision;tx.put('calls',row);
   const binding=tx.get<Binding>('bindings',c!.bindingId);if(binding?.activeCallId===id){delete binding.activeCallId;tx.put('bindings',binding);}
  });
 }
 async retryCleanup(){
  for(const c of await this.store.openCalls<CallRecord>()){
   if(!await this.ownsCall(c))continue;
   if(c.direction==='outbound'&&c.dialSubmitted&&!c.chertCallId){
    try{const result=await this.setup.control.callbackStatus(await this.setup.token(c.bindingId),c.requestId);
     if(result.call_id){await this.update(c.id,row=>{row.chertCallId=result.call_id;row.dialUncertain=false;if(row.state==='preparing')row.state='accepted';});if(c.state!=='cleanup')this.watch(c.id);}
     else if(['failed','rejected','denied','cancelled'].includes(result.status)){await this.update(c.id,row=>{row.chertEnded=true;});await this.end(c.id,result.reason??'callback_rejected');}
    }catch{/* Never retry a possibly submitted dial. */}
   }
   if(c.state==='cleanup'||Date.now()>=c.expiresAt)await this.end(c.id,c.reason??'expired');
  }
 }
 async disconnect(bindingId:string){for(const c of await this.store.openCalls<CallRecord>())if(c.bindingId===bindingId)await this.end(c.id,'disconnected');}
 async recover(){for(const c of await this.store.openCalls<CallRecord>()){if(!await this.ownsCall(c))continue;await this.update(c.id,row=>{row.preparing=false;});await this.end(c.id,'process_restart');}}
 async stop(){this.stopped=true;for(const c of await this.store.openCalls<CallRecord>())if(await this.ownsCall(c))await this.end(c.id,'shutdown');}
}
function within<T>(work:Promise<T>,ms:number):Promise<T>{let timer:ReturnType<typeof setTimeout>;return Promise.race([work,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('deadline')),Math.max(1,ms));})]).finally(()=>clearTimeout(timer));}
