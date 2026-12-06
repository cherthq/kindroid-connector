import {randomUUID} from 'node:crypto';
import {DemoControl,type DemoSession} from './chert/demo-control.js';
import {RelayConnection,type RelayState} from './chert/relay.js';
import type {Store,RecordValue} from './store.js';
import {Serial} from './store.js';
import {Sealer,fieldAad} from './seal.js';
import type {Binding} from './models.js';
import type {Logger} from './log.js';
import type {DemoPhoneView} from './web/app.js';
import type {MediaRooms} from './media/rooms.js';
import type {VoiceRunner} from './voice/session.js';
import type {ConversationTransport} from './kindroid/demo-bridge.js';
import {Calls} from './calls.js';
import {Messages} from './messages.js';

interface PhoneSession extends RecordValue {id:string;key:string;createdAt:number;expiresAt:number;remoteId?:string;credential?:string;phrase?:string;}
interface PhoneDemoOptions {bindingId:string;control:DemoControl;store:Store;seal:Sealer;log:Logger;rooms:MediaRooms;voice:VoiceRunner;turns:ConversationTransport;relayOrigin:string;}
const usableLine=(line:string)=>/^\+[1-9]\d{7,14}$/.test(line)||/^[a-z\d.!#$%*+/=?^_`{|}~-]+@[a-z\d.-]+\.[a-z]{2,}$/i.test(line);
/** One owner-sponsored line; browser sessions carry no Chert account or project grant. */
export class PhoneDemo {
 private holder?:RelayConnection;private relayState:RelayState='stopped';private running=false;private line?:string;
 private calls?:Calls;private messages?:Messages;private serial=new Serial();private starts:number[]=[];
 constructor(private readonly o:PhoneDemoOptions){}
 private async binding(){const b=await this.o.store.get<Binding>('bindings',this.o.bindingId);if(!b||b.kind!=='shared-demo')throw new Error('demo_unavailable');return b;}
 async start(){
  const {control,store,seal,bindingId,log}=this.o;
  const who=await control.identity();let b=await this.binding();
  if(b.projectId&&(b.projectId!==who.project.id||b.lineId!==who.line_id))throw new Error('demo_sponsor_conflict');
  const lines=await control.lines('',who.project.id);const line=lines.find(l=>l.id===who.line_id);
  if(!line||!line.phone_number||!usableLine(line.phone_number)||!line.supports_audio)throw new Error('demo_line_unavailable');
  if(b.scope&&(b.scope.project_id!==who.project.id||b.scope.line_id!==who.line_id))throw new Error('demo_scope_conflict');
  this.line=line.phone_number;
  const connectors=await control.connectors('',who.project.id);
  if(!b.scope){
   // Lost enrollment credentials require operator recovery; never silently replace a holder.
   if(connectors.some(c=>c.scope.line_id===who.line_id&&c.state!=='revoked'))throw new Error('demo_enrollment_requires_recovery');
   const enrollment=await control.enroll('',who.project.id,who.line_id,'kindroid-demo');
   if(enrollment.scope.project_id!==who.project.id||enrollment.scope.line_id!==who.line_id)throw new Error('demo_scope_conflict');
   b=await store.mutate<Binding>('bindings',bindingId,current=>({...current,projectId:who.project.id,projectName:who.project.name??'Kindroid demo',lineId:who.line_id,line:seal.seal(line.phone_number!,fieldAad(bindingId,'line')),scope:enrollment.scope,connection:seal.seal(enrollment.credentials.connection,fieldAad(bindingId,'connection')),recovery:seal.seal(enrollment.credentials.recovery,fieldAad(bindingId,'recovery')),messagingEnabled:true,updatedAt:Date.now()}));
  }
  if(!b.scope||!b.connection)throw new Error('demo_enrollment_requires_recovery');
  const other=connectors.find(c=>c.scope.line_id===who.line_id&&c.state==='active'&&c.scope.binding_id!==b.scope!.binding_id);if(other)throw new Error('demo_line_busy');
  if(!connectors.some(c=>c.state==='active'&&c.scope.binding_id===b.scope!.binding_id))await control.activate('',b.projectId,b.scope.binding_id,null,line.assignment_generation);
  b=await store.mutate<Binding>('bindings',bindingId,current=>({...current,status:'ready',messagingEnabled:true,updatedAt:Date.now()}));
  const facade={control,token:async(id:string)=>{if(id!==bindingId)throw new Error('demo_binding_conflict');return '';},cleanupCall:async(id:string,call:string)=>{if(id!==bindingId)throw new Error('demo_binding_conflict');const current=await this.binding();return control.cleanupCall('',current.projectId,current.lineId,call);}};
  this.calls=new Calls(store,facade,seal,this.o.rooms,this.o.voice,this.o.turns,{enabled:true,pilotProjects:new Set([b.projectId]),outboundEnabled:false,maxSeconds:null,demo:{bindingId,authorize:async(current,frame)=>control.authorize(frame.call_id,current.scope!.binding_id),authorizeActive:async(current,callId)=>control.authorize(callId,current.scope!.binding_id)}},log);
  this.messages=new Messages(store,seal,facade,this.o.turns,log,bindingId);
  await this.calls.recover();
  this.holder=new RelayConnection({origin:this.o.relayOrigin,credential:seal.open(b.connection!,fieldAad(bindingId,'connection')),scope:b.scope!,handler:this.calls.handler(bindingId),log,bindingId});
  this.holder.on('state',state=>{this.relayState=state;if(state!=='active'&&state!=='connecting')void this.calls?.disconnect(bindingId).catch(()=>log.error('demo_cleanup_failed'));});
  this.holder.on('line_taken',()=>{this.running=false;void this.calls?.disconnect(bindingId).catch(()=>log.error('demo_cleanup_failed'));});
  this.running=true;this.holder.start();
 }
 async tick(){if(!this.running)return;await this.calls?.retryCleanup();await this.messages?.tick();}
 async stop(){this.running=false;this.holder?.stop();await this.messages?.stop();await this.calls?.stop();}
 private withPhrase(row:PhoneSession,remote:DemoSession):DemoSession {return remote.status==='pending'&&row.phrase?{...remote,phrase:this.o.seal.open(row.phrase,fieldAad(row.id,'demoPhrase'))}:remote;}
 private async view(remote?:DemoSession):Promise<DemoPhoneView>{
  if(remote&&(!this.line||remote.receiving_number!==this.line))throw new Error('demo_line_conflict');
  const b=await this.binding();const available=this.running&&b.status==='ready';const kinReady=!b.activeCallId&&!b.kindroidBlockedTurnId;const verified=remote?.status==='verified'&&Date.parse(remote.expires_at)>Date.now();
  return {available,verified:!!verified,canCall:!!verified&&available&&this.relayState==='active'&&remote?.call_ready===true&&kinReady,
   ...(remote&&usableLine(remote.receiving_number)?{line:remote.receiving_number}:{}),
   ...(remote?.status==='pending'&&remote.phrase?{phrase:remote.phrase}:{}),
   ...(remote?{expiresAt:Date.parse(remote.expires_at)}:{}),
   notice:!available?'The demo phone line is being connected. You can try a message below.':remote?.unavailable_reason==='phone_already_connected'?'Your phone is already connected to another app on this number. Disconnect that connection, then get a new hello code.':remote?.status==='expired'||remote?.status==='revoked'?'This phone session ended. Get a new hello code.':verified?(remote?.call_ready&&this.relayState==='active'&&kinReady?'Connected. Text Leilani or choose Call Kin. Use the same phone number as your FaceTime caller ID.':'Your phone is connected. FaceTime Audio is busy or not ready yet.'):remote?'Send the hello message from your iPhone, then check the connection.':'Get a hello code to connect your iPhone. No Chert sign-in needed.'};
 }
 async status(browserId:string):Promise<DemoPhoneView>{
  const row=await this.o.store.get<PhoneSession>('setups',`phone:${browserId}`);
  if(!row?.remoteId||!row.credential)return this.view();
  if(row.expiresAt<=Date.now())return {...await this.view(),notice:'This phone session ended. Get a new hello code.'};
  const remote=await this.o.control.session(row.remoteId,this.o.seal.open(row.credential,fieldAad(row.id,'demoCredential')));if(remote.id!==row.remoteId)throw new Error('demo_session_conflict');return this.view(this.withPhrase(row,remote));
 }
 async end(browserId:string):Promise<DemoPhoneView>{return this.serial.run(browserId,async()=>{
  const id=`phone:${browserId}`;const row=await this.o.store.get<PhoneSession>('setups',id);
  if(row?.remoteId&&row.credential){const remote=await this.o.control.endSession(row.remoteId,this.o.seal.open(row.credential,fieldAad(id,'demoCredential')));if(remote.id!==row.remoteId||!['expired','revoked'].includes(remote.status))throw new Error('demo_session_conflict');row.expiresAt=Date.now();delete row.credential;delete row.phrase;await this.o.store.put('setups',row);}
  return {...await this.view(),notice:'Demo session ended. Your phone is disconnected from this demo.'};
 });}
 async begin(browserId:string):Promise<DemoPhoneView>{return this.serial.run(browserId,async()=>{
  if(!this.running)throw new Error('demo_unavailable');
  const now=Date.now();this.starts=this.starts.filter(t=>t>now-60_000);if(this.starts.length>=30)throw new Error('demo_rate_limited');this.starts.push(now);
  const {store,seal,control}=this.o;const id=`phone:${browserId}`;let row=await store.get<PhoneSession>('setups',id);
  if(row?.remoteId&&row.credential&&row.expiresAt>now){const remote=await control.session(row.remoteId,seal.open(row.credential,fieldAad(id,'demoCredential')));if(remote.id!==row.remoteId)throw new Error('demo_session_conflict');if(['pending','verified'].includes(remote.status))return this.view(this.withPhrase(row,remote));}
  if(!row||row.expiresAt<=now||row.remoteId){row={id,key:randomUUID(),createdAt:now,expiresAt:now+30*60_000};await store.put('setups',row);}
  // Retain the same key across ambiguous POST failures; no duplicate guest allocation.
  const remote=await control.startSession(row.key);if(!remote.session_token)throw new Error('demo_session_invalid');
  row.remoteId=remote.id;if(remote.phrase)row.phrase=seal.seal(remote.phrase,fieldAad(id,'demoPhrase'));row.credential=seal.seal(remote.session_token,fieldAad(id,'demoCredential'));row.expiresAt=Math.min(Date.parse(remote.expires_at),now+30*60_000);await store.put('setups',row);
  return this.view(remote);
 });}
}
