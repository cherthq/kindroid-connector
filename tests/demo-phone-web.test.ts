import {describe,it,expect,vi} from 'vitest';
import {runInNewContext} from 'node:vm';
import {createApp,type WebServices} from '../src/web/app.js';
import {DEMO_PHONE_SCRIPT} from '../src/web/demo.js';
const origin='https://kindroid.example';
function fixture(){const services={status:vi.fn(async()=>({step:'start'})),demoPhoneStatus:vi.fn(async()=>({available:true,verified:false,canCall:false})),startDemoPhone:vi.fn(async()=>({available:true,verified:false,canCall:false,line:'+15555550123',phrase:'hello ABCDEF-234567'}))} as unknown as WebServices;return {services,app:createApp(services,{publicOrigin:origin,sessionSecret:'synthetic-session-secret-'.repeat(3)})};}
describe('unified page and phone guest boundary',()=>{
 it('shows demo and own Kin setup together and redirects the legacy demo URL',async()=>{const f=fixture();const html=await(await f.app.request(origin)).text();expect(html).toContain('id="demo"');expect(html).toContain('id="your-kin"');expect(html).toContain('id="demo-chat"');expect(html).toContain('No Chert account needed');expect(html).toContain('Call Kin');expect(html).not.toContain('href="facetime-audio:');expect(html).not.toContain('href="/demo"');const old=await f.app.request(origin+'/demo');expect(old.status).toBe(302);expect(old.headers.get('location')).toBe('/#demo');});
 it('starts only with its signed browser session, same origin and CSRF; ignores no claimed phone',async()=>{const f=fixture();const initial=await f.app.request(origin);const html=await initial.text();const csrf=html.match(/name="csrf-token" content="([^"]+)"/)![1]!;const cookie=initial.headers.get('set-cookie')!.split(';')[0]!;const headers={cookie,origin,'x-csrf-token':csrf,'content-type':'application/json'};const post=(body:unknown={},extra={})=>f.app.request(origin+'/demo/phone/start',{method:'POST',headers:{...headers,...extra},body:JSON.stringify(body)});expect((await post({}, {cookie:''})).status).toBe(403);expect((await post({}, {origin:'https://evil.example'})).status).toBe(403);expect((await post({phone:'+15555550124'})).status).toBe(400);expect(f.services.startDemoPhone).not.toHaveBeenCalled();expect((await post()).status).toBe(200);expect(f.services.startDemoPhone).toHaveBeenCalledExactlyOnceWith(expect.any(String));});
 it('requires CSRF and ignores no browser-selected identity when ending a demo',async()=>{
  const f=fixture();f.services.endDemoPhone=vi.fn(async()=>({available:true,verified:false,canCall:false}));const initial=await f.app.request(origin);const html=await initial.text();const csrf=html.match(/name="csrf-token" content="([^"]+)"/)![1]!;const cookie=initial.headers.get('set-cookie')!.split(';')[0]!;
  const post=(body:unknown,proof=csrf)=>f.app.request(origin+'/demo/phone/end',{method:'POST',headers:{cookie,origin,'content-type':'application/json','x-csrf-token':proof},body:JSON.stringify(body)});
  expect((await post({},'bad')).status).toBe(403);expect((await post({session_id:'other'})).status).toBe(400);expect(f.services.endDemoPhone).not.toHaveBeenCalled();expect((await post({})).status).toBe(200);expect(f.services.endDemoPhone).toHaveBeenCalledExactlyOnceWith(expect.any(String));
 });
 it('does not accept public capabilities or browser-selected session IDs',async()=>{const f=fixture();await f.app.request(origin+'/demo/phone/status?session_id=other');expect(f.services.demoPhoneStatus).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9-]{36}$/));expect(f.services.demoPhoneStatus).not.toHaveBeenCalledWith('other');});
});
describe('actual demo phone browser script',()=>{
 it('offers FaceTime only for a verified ready line, clears stale links, and polls after readiness',async()=>{
  const nodes=new Map<string,any>();for(const name of ['demo-phone','demo-phone-start','demo-phone-check','demo-phone-details','demo-line','demo-phrase','demo-text-link','demo-call-link','demo-call-unavailable','demo-phone-status','demo-copy','demo-phone-end'])nodes.set('#'+name,{hidden:false,disabled:false,textContent:'',handlers:new Map(),addEventListener(name:string,fn:any){this.handlers.set(name,fn);},removeAttribute(name:string){delete this[name];}});
  let state:any={available:true,verified:false,canCall:true,line:'+15555550123',phrase:'hello ABCDEF-234567'};let timer:undefined|(()=>Promise<void>);
  const requests:any[]=[];
  runInNewContext(DEMO_PHONE_SCRIPT,{document:{hidden:false,querySelector:(key:string)=>key.startsWith('meta')?{content:'test-csrf'}:nodes.get(key)},setTimeout:(fn:()=>Promise<void>)=>{timer=fn;},clearTimeout:()=>{timer=undefined;},fetch:async(path:string,init:any)=>{requests.push({path,init});return Response.json(state);}});
  await new Promise(r=>setImmediate(r));const call=nodes.get('#demo-call-link');expect(call.hidden).toBe(true);expect(call.href).toBeUndefined();expect(nodes.get('#demo-text-link').href).toBe('sms:%2B15555550123&body=hello%20ABCDEF-234567');
  state={available:true,verified:true,canCall:true,line:'+15555550123'};await timer!();expect(call.hidden).toBe(false);expect(call.href).toBe('facetime-audio:%2B15555550123');expect(timer).toBeTypeOf('function');
  state={available:false,verified:true,canCall:true,line:'+15555550123'};await timer!();expect(call.hidden).toBe(true);expect(call.href).toBeUndefined();
  state={available:true,verified:true,canCall:true,line:'javascript:alert(1)'};await timer!();expect(call.hidden).toBe(true);expect(call.href).toBeUndefined();expect(nodes.get('#demo-text-link').href).toBeUndefined();
 });
});
