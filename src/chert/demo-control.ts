import {z} from 'zod';
import {ChertControl,ChertError,lineSchema} from './control.js';
const uuid=z.string().uuid();
const sessionSchema=z.object({id:uuid,status:z.enum(['pending','verified','expired','revoked']),session_token:z.string().regex(/^fkd_[A-Za-z0-9_-]{43}$/).optional(),phrase:z.string().max(100).nullable().optional(),receiving_number:z.string().max(254),expires_at:z.string().datetime({offset:true}),call_ready:z.boolean().optional(),unavailable_reason:z.string().max(100).nullable().optional(),facetime_audio_url:z.string().nullable().optional()});
export type DemoSession=z.infer<typeof sessionSchema>;
/** A confidential client for one server-configured sponsor. No browser/project credential is accepted. */
export class DemoControl extends ChertControl {
 constructor(origin:string,private readonly secret:string,private readonly network:typeof fetch=fetch){super(origin,network,secret);}
 protected override async request(method:'GET'|'POST',path:string,options:{token?:string;project?:string;body?:unknown;idempotencyKey?:string}):Promise<unknown>{
  return this.api('POST','/api/v1/kindroid/demo/request',{method,path:new URL(path,this.origin).pathname,...(options.body!==undefined?{body:options.body}:{}),...(options.idempotencyKey?{idempotency_key:options.idempotencyKey}:{})});
 }
 private async api(method:string,path:string,body?:unknown,token?:string,idempotency?:string):Promise<unknown>{
  const url=new URL(path,this.origin);if(url.origin!==this.origin||!url.pathname.startsWith('/api/v1/kindroid/demo/'))throw new Error('demo_endpoint_invalid');
  let response:Response;
  try{response=await this.network(url,{method,redirect:'error',signal:AbortSignal.timeout(15_000),headers:{accept:'application/json','x-chert-kindroid-client':this.secret,...(body!==undefined?{'content-type':'application/json'}:{}),...(token?{authorization:`Bearer ${token}`} :{}),...(idempotency?{'idempotency-key':idempotency}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})});}
  catch{throw new ChertError('network',undefined,undefined);}
  if(!response.ok)throw await this.refusal(response);
  return ((await this.json(response)) as {data?:unknown}|null)?.data;
 }
 async identity(){return z.object({project:z.object({id:uuid,name:z.string().nullable()}),line_id:uuid,session_mode:z.literal('byor')}).parse(await this.request('GET','/api/v1/cli/whoami',{}));}
 override async lines(_token:string,_project:string){
  // The fixed sponsor endpoint returns raw line capabilities, without the normal
  // customer video entitlement projection. This demo only admits audio calls.
  const result=z.object({items:z.array(lineSchema.extend({video_eligible:z.boolean().optional()}))}).safeParse(await this.request('GET','/api/v1/lines',{}));
  if(!result.success)throw new ChertError('invalid',200,'response_invalid');
  return result.data.items.map(line=>({...line,video_eligible:false}));
 }
 async startSession(key:string):Promise<DemoSession>{return sessionSchema.parse(await this.api('POST','/api/v1/kindroid/demo/sessions',{session_key:uuid.parse(key)}));}
 async session(id:string,token:string):Promise<DemoSession>{return sessionSchema.parse(await this.api('GET',`/api/v1/kindroid/demo/sessions/${uuid.parse(id)}`,undefined,token));}
 async endSession(id:string,token:string):Promise<DemoSession>{return sessionSchema.parse(await this.api('DELETE',`/api/v1/kindroid/demo/sessions/${uuid.parse(id)}`,undefined,token));}
 async authorize(callId:string,bindingId:string):Promise<{expiresAt:number}>{
  const data=z.object({session_id:uuid,expires_at:z.string().datetime({offset:true})}).parse(await this.request('POST','/api/v1/kindroid/demo/authorize',{body:{call_id:uuid.parse(callId),binding_id:uuid.parse(bindingId)}}));
  return {expiresAt:Date.parse(data.expires_at)};
 }
 override async messages(_token:string,cursor?:string){
  if(cursor&&!/^\d+$/.test(cursor))throw new Error('invalid_cursor');
  const page=z.object({items:z.array(z.discriminatedUnion('state',[z.object({id:uuid,state:z.literal('received'),text:z.string().max(8000),created_at:z.string(),cursor:z.string().regex(/^\d+$/),session_id:uuid}),z.object({id:uuid,state:z.literal('cancelled'),text:z.null(),created_at:z.string(),cursor:z.string().regex(/^\d+$/),session_id:uuid})])).max(50),next_cursor:z.string().regex(/^\d+$/)}).parse(await this.api('GET','/api/v1/kindroid/demo/messages'+(cursor?`?cursor=${cursor}`:'')));
  return {...page,items:page.items.map(item=>({...item,text:item.text??''}))};
 }
 override async sendMessage(_token:string,text:string,inReplyTo:string,key:string){return z.object({id:uuid,state:z.enum(['sent','pending','dispatching','unknown','cancelled'])}).parse(await this.api('POST','/api/v1/kindroid/demo/messages',{in_reply_to:inReplyTo,text},undefined,key));}
 override async cleanupCall(token:string,project:string,line:string,call:string){await this.endCall(token,project,line,call);return {terminal:await this.callReadiness(token,project,line,call)==='terminal'};}
}
