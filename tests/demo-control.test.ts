import {describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {DemoControl} from '../src/chert/demo-control.js';
import {ChertError} from '../src/chert/control.js';

const origin='https://chert.example.test';
const secret='synthetic-confidential-client-'+ 's'.repeat(32);
const sessionToken='fkd_'+'a'.repeat(43);
const data=(value:unknown)=>Response.json({data:value});
function session(){return {id:randomUUID(),status:'pending',session_token:sessionToken,phrase:'hello ABCDEF-GHJKLM',receiving_number:'+15555550123',expires_at:'2026-12-06T01:30:00Z',call_ready:false};}
function fixture(reply:unknown={}){
 const network=vi.fn<typeof fetch>(async()=>data(reply));const control=new DemoControl(origin,secret,network);
 const request=(index=0)=>{const [url,init]=network.mock.calls[index]!;return {url:new URL(String(url)),init:init!,headers:new Headers(init?.headers),body:init?.body?JSON.parse(String(init.body)):undefined};};
 return {control,network,request};
}
describe('confidential sponsored-demo control client',()=>{
 it('accepts raw sponsor audio capabilities without inferring video entitlement',async()=>{
  const line={id:randomUUID(),status:'available',supports_audio:true,supports_video:true,assignment_generation:9};
  const f=fixture({items:[line]});
  expect(await f.control.lines('',randomUUID())).toEqual([{...line,video_eligible:false}]);
  f.network.mockResolvedValueOnce(data({items:[{...line,video_eligible:true}]}));
  expect((await f.control.lines('',randomUUID()))[0]?.video_eligible).toBe(false);
  f.network.mockResolvedValueOnce(data({items:[{...line,supports_audio:'true'}]}));
  await expect(f.control.lines('',randomUUID())).rejects.toMatchObject({code:'response_invalid'});
 });
 it('starts a guest session with a stable key and server-only client credential',async()=>{
  const response=session();const f=fixture({...response,project_secret:'must-not-propagate'});const key=randomUUID();
  expect(await f.control.startSession(key)).toEqual(response);const r=f.request();
  expect(r.url.href).toBe(origin+'/api/v1/kindroid/demo/sessions');expect(r.init.method).toBe('POST');expect(r.init.redirect).toBe('error');expect(r.init.signal).toBeInstanceOf(AbortSignal);
  expect(r.headers.get('x-chert-kindroid-client')).toBe(secret);expect(r.headers.has('authorization')).toBe(false);expect(r.body).toEqual({session_key:key});expect(r.url.href).not.toContain(secret);
 });
 it('uses the session capability only in the Authorization header',async()=>{
  const response=session();delete (response as Partial<typeof response>).session_token;const f=fixture(response);
  await f.control.session(response.id,sessionToken);const r=f.request();
  expect(r.url.href).toBe(origin+`/api/v1/kindroid/demo/sessions/${response.id}`);expect(r.init.method).toBe('GET');expect(r.body).toBeUndefined();expect(r.headers.get('authorization')).toBe(`Bearer ${sessionToken}`);expect(r.headers.get('x-chert-kindroid-client')).toBe(secret);expect(r.url.search).toBe('');
 });
 it('authorizes calls through the implemented gateway rather than a nonexistent direct route',async()=>{
  const expires='2026-12-06T01:30:00Z';const f=fixture({session_id:randomUUID(),expires_at:expires});const call=randomUUID(),binding=randomUUID();
  expect(await f.control.authorize(call,binding)).toEqual({expiresAt:Date.parse(expires)});const r=f.request();
  expect(r.url.href).toBe(origin+'/api/v1/kindroid/demo/request');expect(r.body).toEqual({method:'POST',path:'/api/v1/kindroid/demo/authorize',body:{call_id:call,binding_id:binding}});expect(r.headers.has('authorization')).toBe(false);
 });
 it.each(['https://attacker.example/path','../secret','not-a-uuid'])('rejects an invalid identity %s before making a network request',async invalid=>{
  const f=fixture();await expect(f.control.startSession(invalid)).rejects.toThrow();await expect(f.control.session(invalid,sessionToken)).rejects.toThrow();await expect(f.control.authorize(invalid,randomUUID())).rejects.toThrow();await expect(f.control.authorize(randomUUID(),invalid)).rejects.toThrow();expect(f.network).not.toHaveBeenCalled();
 });
 it('refuses a noncanonical configured origin before forwarding credentials',async()=>{
  const network=vi.fn<typeof fetch>();const control=new DemoControl(origin+'/untrusted-path',secret,network);
  await expect(control.startSession(randomUUID())).rejects.toThrow('demo_endpoint_invalid');expect(network).not.toHaveBeenCalled();
 });
 it.each([{id:'invalid'}, {status:'unexpected'}, {session_token:'fka_'+'a'.repeat(43)}, {expires_at:'not-a-date'}])('rejects malformed typed session data %j',async bad=>{
  const f=fixture({...session(),...bad});await expect(f.control.startSession(randomUUID())).rejects.toThrow();
 });
 it('revokes a guest using only its exact session capability in the authorization header',async()=>{
  const value={...session(),status:'expired',call_ready:false};const f=fixture(value);await f.control.endSession(value.id,value.session_token!);const r=f.request();expect(r.url.pathname).toBe('/api/v1/kindroid/demo/sessions/'+value.id);expect(r.headers.get('authorization')).toBe('Bearer '+value.session_token);expect(r.url.href).not.toContain(value.session_token);expect(f.network.mock.calls[0]?.[1]?.method).toBe('DELETE');
 });
 it('requires UUID session IDs and a valid expiry in a guest authorization response',async()=>{
  const f=fixture({session_id:'unexpected',expires_at:'2026-12-06T01:30:00Z'});await expect(f.control.authorize(randomUUID(),randomUUID())).rejects.toThrow();
  f.network.mockResolvedValueOnce(data({session_id:randomUUID(),expires_at:'invalid'}));await expect(f.control.authorize(randomUUID(),randomUUID())).rejects.toThrow();
 });
 it('keeps cancelled receipts textless while preserving their cursor and session identity',async()=>{
  const cancelled={id:randomUUID(),session_id:randomUUID(),state:'cancelled',text:null,cursor:'17',created_at:'2026-12-06T00:00:00Z'};
  const received={...cancelled,id:randomUUID(),state:'received',text:'Synthetic incoming message',cursor:'18'};
  const f=fixture({items:[cancelled,received],next_cursor:'18'});
  expect(await f.control.messages('ignored-browser-credential','16')).toEqual({items:[{...cancelled,text:''},received],next_cursor:'18'});
  const r=f.request();expect(r.url.pathname).toBe('/api/v1/kindroid/demo/messages');expect(r.url.searchParams.get('cursor')).toBe('16');expect(r.headers.has('authorization')).toBe(false);expect(r.headers.get('x-chert-kindroid-client')).toBe(secret);
  f.network.mockResolvedValueOnce(data({items:[{...cancelled,text:'Forbidden hidden text'}],next_cursor:'17'}));await expect(f.control.messages('')).rejects.toThrow();
 });
 it('rejects malformed cursors before transport and oversized or mismatched receipt responses',async()=>{
  const f=fixture();await expect(f.control.messages('','1&leak=secret')).rejects.toThrow('invalid_cursor');expect(f.network).not.toHaveBeenCalled();
  const row={id:randomUUID(),session_id:randomUUID(),state:'received',text:'x'.repeat(8001),cursor:'1',created_at:'2026-12-06T00:00:00Z'};
  f.network.mockResolvedValueOnce(data({items:[row],next_cursor:'1'}));await expect(f.control.messages('')).rejects.toThrow();
  f.network.mockResolvedValueOnce(data({items:Array.from({length:51},()=>({...row,text:'short'})),next_cursor:'1'}));await expect(f.control.messages('')).rejects.toThrow();
 });
 it('sends a reply only with a receipt reference and stable idempotency header, never a destination',async()=>{
  const receipt=randomUUID(),key=randomUUID(),reply=randomUUID();const f=fixture({id:reply,state:'sent'});
  expect(await f.control.sendMessage('ignored-browser-credential','Synthetic reply',receipt,key)).toEqual({id:reply,state:'sent'});const r=f.request();
  expect(r.url.href).toBe(origin+'/api/v1/kindroid/demo/messages');expect(r.body).toEqual({in_reply_to:receipt,text:'Synthetic reply'});expect(r.headers.get('idempotency-key')).toBe(key);expect(r.headers.has('authorization')).toBe(false);expect(r.url.href).not.toContain(key);
 });
 it('routes inherited line, enrollment and cleanup operations through the fixed sponsor gateway',async()=>{
  const project=randomUUID(),line=randomUUID(),binding=randomUUID(),call=randomUUID();const scope={project_id:project,line_id:line,binding_id:binding,binding_epoch:1,instance_id:randomUUID(),connection_generation:1,session_mode:'byor'};
  const credentials={connection:'ftc_'+'b'.repeat(43),recovery:'ftc_'+'c'.repeat(43)};const f=fixture();
  f.network.mockResolvedValueOnce(data({items:[{id:line,status:'available',supports_audio:true,supports_video:false,video_eligible:false,assignment_generation:1}]}));
  expect(await f.control.lines('ignored-browser-token',project)).toHaveLength(1);expect(f.request().body).toEqual({method:'GET',path:'/api/v1/lines'});
  f.network.mockResolvedValueOnce(data({scope,state:'standby',credentials}));expect(await f.control.enroll('ignored-browser-token',project,line,'kindroid-demo')).toEqual({scope,credentials});
  expect(f.request(1).body).toEqual({method:'POST',path:'/api/v1/connectors',body:{action:'enroll',line_id:line,name:'kindroid-demo',environment:'production',session_mode:'byor'}});
  f.network.mockResolvedValueOnce(data({id:call,status:'ending'})).mockResolvedValueOnce(data({id:call,project_id:project,line_id:line,status:'ended',facetime_call_events:[]}));
  expect(await f.control.cleanupCall('',project,line,call)).toEqual({terminal:true});
  expect(f.request(2).body).toEqual({method:'POST',path:`/api/v1/calls/${call}/end`,body:{line_id:line}});expect(f.request(3).body).toEqual({method:'GET',path:`/api/v1/calls/${call}`});
  for(let i=0;i<4;i++){const r=f.request(i);expect(r.url.href).toBe(origin+'/api/v1/kindroid/demo/request');expect(r.headers.has('authorization')).toBe(false);expect(r.headers.has('x-chert-project-id')).toBe(false);expect(r.headers.get('x-chert-kindroid-client')).toBe(secret);}
 });
 it('rejects mismatched enrollment and cleanup identities from the backend',async()=>{
  const project=randomUUID(),line=randomUUID(),call=randomUUID();const f=fixture({scope:{project_id:randomUUID(),line_id:line,binding_id:randomUUID(),binding_epoch:1,instance_id:randomUUID(),connection_generation:1},state:'standby',credentials:{connection:'ftc_'+'b'.repeat(43),recovery:'ftc_'+'c'.repeat(43)}});
  await expect(f.control.enroll('',project,line,'demo')).rejects.toMatchObject({code:'response_invalid'});
  f.network.mockResolvedValueOnce(data({status:'ending'})).mockResolvedValueOnce(data({id:call,project_id:randomUUID(),line_id:line,status:'ended',facetime_call_events:[]}));await expect(f.control.cleanupCall('',project,line,call)).rejects.toMatchObject({code:'response_invalid'});
 });
 it('does not treat queued cleanup as terminal',async()=>{
  const project=randomUUID(),line=randomUUID(),call=randomUUID();const f=fixture();f.network.mockResolvedValueOnce(data({status:'ending'})).mockResolvedValueOnce(data({id:call,project_id:project,line_id:line,status:'active',facetime_call_events:[]}));expect(await f.control.cleanupCall('',project,line,call)).toEqual({terminal:false});
 });
 it('sanitizes network errors and preserves definite rejection or ambiguous server failure',async()=>{
  const f=fixture();f.network.mockRejectedValueOnce(new Error(secret));await expect(f.control.startSession(randomUUID())).rejects.toEqual(new ChertError('network',undefined,undefined));
  f.network.mockResolvedValueOnce(Response.json({error:{code:'kindroid_demo_invalid'}},{status:403}));await expect(f.control.startSession(randomUUID())).rejects.toMatchObject({kind:'forbidden',ambiguous:false,code:'kindroid_demo_invalid'});
  f.network.mockResolvedValueOnce(Response.json({error:{code:'provider private text '+secret}},{status:503}));await expect(f.control.startSession(randomUUID())).rejects.toMatchObject({kind:'server',ambiguous:true,code:undefined});
 });
});
