import {afterEach,describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {PhoneDemo} from '../src/phone-demo.js';
import {MemoryStore} from '../src/store.js';
import {Sealer} from '../src/seal.js';
import {silentLogger} from '../src/log.js';
import type {DemoControl,DemoSession} from '../src/chert/demo-control.js';
import type {Binding} from '../src/models.js';
import type {MediaRooms} from '../src/media/rooms.js';
import type {VoiceRunner} from '../src/voice/session.js';
import type {ConversationTransport} from '../src/kindroid/demo-bridge.js';

vi.mock('../src/chert/relay.js',()=>({RelayConnection:class {
  handlers=new Map<string,(value:string)=>void>();
  on(event:string,handler:(value:string)=>void){this.handlers.set(event,handler);}
  start(){this.handlers.get('state')?.('active');}
  stop(){this.handlers.get('state')?.('stopped');}
}}));
const close:Array<()=>Promise<void>>=[];afterEach(async()=>{for(const fn of close.splice(0))await fn();});
async function fixture(){
  const store=new MemoryStore(),seal=new Sealer(new Map([[1,Buffer.alloc(32,29)]]));
  const bindingId=randomUUID(),projectId=randomUUID(),lineId=randomUUID(),browserId=randomUUID();const line='+15555550112';
  const scope={project_id:projectId,line_id:lineId,binding_id:randomUUID(),binding_epoch:1,instance_id:randomUUID(),connection_generation:1,session_mode:'byor' as const};
  await store.put('bindings',{id:bindingId,kind:'shared-demo',projectId:'',lineId:'',status:'setup',kinId:'synthetic-demo',voice:'connector',pairingGeneration:0});
  const remote:DemoSession={id:randomUUID(),status:'pending',session_token:'fkd_'+'x'.repeat(43),phrase:'hello SYNTHETIC',receiving_number:line,expires_at:new Date(Date.now()+600_000).toISOString(),call_ready:false};
  const control={identity:vi.fn(async()=>({project:{id:projectId,name:'Sponsored demo'},line_id:lineId,session_mode:'byor'})),
    lines:vi.fn(async()=>[{id:lineId,phone_number:line,supports_audio:true,assignment_generation:1}]),
    connectors:vi.fn(async():Promise<Array<{scope:typeof scope;state:string}>>=>[]),
    enroll:vi.fn(async()=>({scope,credentials:{connection:'synthetic-connection',recovery:'synthetic-recovery'}})),
    activate:vi.fn(async()=>{}),startSession:vi.fn(async(_key:string)=>({...remote})),session:vi.fn(async(_id:string,_token:string)=>({...remote,session_token:undefined,phrase:undefined})),
    endSession:vi.fn(async()=>({...remote,status:'expired' as const,call_ready:false})),
    authorize:vi.fn(async()=>({expiresAt:Date.now()+60_000})),cleanupCall:vi.fn(async()=>({terminal:true})),
  };
  const rooms={create:vi.fn(),delete:vi.fn()},voice={start:vi.fn()},turns={stream:vi.fn(),streamMessage:vi.fn(),messageResult:vi.fn(),cancelCall:vi.fn()};
  const phone=new PhoneDemo({bindingId,store,seal,control:control as unknown as DemoControl,rooms:rooms as unknown as MediaRooms,voice:voice as unknown as VoiceRunner,turns:turns as unknown as ConversationTransport,log:silentLogger,relayOrigin:'https://relay.example'});
  close.push(()=>phone.stop());return {phone,store,control,remote,bindingId,browserId,scope,line};
}
describe('independent sponsored phone demo review',()=>{
  it('stores the guest capability sealed and never returns it or a project grant to the browser',async()=>{
    const f=await fixture();await f.phone.start();const view=await f.phone.begin(f.browserId);
    expect(view).toMatchObject({available:true,verified:false,canCall:false,line:f.line,phrase:f.remote.phrase});
    expect(JSON.stringify(view)).not.toContain(f.remote.session_token);expect(JSON.stringify(await f.store.list('setups'))).not.toContain(f.remote.session_token);
    expect((await f.store.get<Binding>('bindings',f.bindingId))?.grant).toBeUndefined();
    expect((await f.store.get<Binding>('bindings',f.bindingId))?.pairing).toBeUndefined();
  });
  it('retains the sealed hello phrase when the real status contract omits it',async()=>{
    const f=await fixture();await f.phone.start();await f.phone.begin(f.browserId);
    expect((await f.phone.status(f.browserId)).phrase).toBe(f.remote.phrase);
    expect((await f.phone.begin(f.browserId)).phrase).toBe(f.remote.phrase);
    expect(JSON.stringify(await f.store.list('setups'))).not.toContain(f.remote.phrase);
  });
  it('explains a phone route conflict without exposing another project or a call link',async()=>{
    const f=await fixture();await f.phone.start();await f.phone.begin(f.browserId);
    f.remote.status='expired';f.remote.unavailable_reason='phone_already_connected';
    const view=await f.phone.status(f.browserId);
    expect(view).toMatchObject({verified:false,canCall:false});
    expect(view.notice).toContain('already connected to another app');
    expect(view.phrase).toBeUndefined();
  });
  it('ends only the current browser guest and erases its local capability',async()=>{
    const f=await fixture();await f.phone.start();await f.phone.begin(f.browserId);
    await f.phone.end(randomUUID());expect(f.control.endSession).not.toHaveBeenCalled();
    const ended=await f.phone.end(f.browserId);expect(ended).toMatchObject({verified:false,canCall:false});
    expect(f.control.endSession).toHaveBeenCalledOnce();expect((await f.store.get<any>('setups',`phone:${f.browserId}`)).credential).toBeUndefined();
  });
  it('preserves the original session request key after an ambiguous allocation response',async()=>{
    const f=await fixture();await f.phone.start();f.control.startSession.mockRejectedValueOnce(new Error('lost_response'));
    await expect(f.phone.begin(f.browserId)).rejects.toThrow('lost_response');await f.phone.begin(f.browserId);
    expect(f.control.startSession).toHaveBeenCalledTimes(2);expect(f.control.startSession.mock.calls[0]?.[0]).toBe(f.control.startSession.mock.calls[1]?.[0]);
  });
  it('keeps concurrent starts for one browser on one remote session',async()=>{
    const f=await fixture();await f.phone.start();await Promise.all([f.phone.begin(f.browserId),f.phone.begin(f.browserId)]);
    expect(f.control.startSession).toHaveBeenCalledOnce();expect(f.control.session).toHaveBeenCalledOnce();
  });
  it('does not create a guest or expose phone details for an unrelated browser session',async()=>{
    const f=await fixture();await f.phone.start();await f.phone.begin(f.browserId);f.control.session.mockClear();
    expect(await f.phone.status(randomUUID())).toMatchObject({verified:false,canCall:false});expect(f.control.session).not.toHaveBeenCalled();
  });
  it('only enables the call link after backend verification and call readiness',async()=>{
    const f=await fixture();await f.phone.start();await f.phone.begin(f.browserId);
    f.remote.status='verified';f.remote.call_ready=false;expect((await f.phone.status(f.browserId)).canCall).toBe(false);
    f.remote.call_ready=true;expect((await f.phone.status(f.browserId)).canCall).toBe(true);
    f.remote.status='revoked';expect((await f.phone.status(f.browserId)).canCall).toBe(false);
  });
  it.each(['activeCallId','kindroidBlockedTurnId'])('hides call readiness while the shared Kin is held by %s',async field=>{
    const f=await fixture();await f.phone.start();await f.phone.begin(f.browserId);f.remote.status='verified';f.remote.call_ready=true;
    await f.store.mutate<Binding>('bindings',f.bindingId,b=>({...b,[field]:randomUUID()}));
    expect((await f.phone.status(f.browserId)).canCall).toBe(false);
  });
  it('refuses a foreign line in session creation instead of exposing an arbitrary dial target',async()=>{
    const f=await fixture();await f.phone.start();f.remote.receiving_number='+15555550999';
    await expect(f.phone.begin(f.browserId)).rejects.toThrow();
  });
  it.each(['line','session'])('refuses a changed %s in authenticated session polling',async changed=>{
    const f=await fixture();await f.phone.start();await f.phone.begin(f.browserId);
    if(changed==='line')f.remote.receiving_number='+15555550999';else f.remote.id=randomUUID();
    await expect(f.phone.status(f.browserId)).rejects.toThrow();
  });
  it('does not replace an existing line connector when enrollment credentials are absent',async()=>{
    const f=await fixture();f.control.connectors.mockResolvedValue([{scope:f.scope,state:'active'}]);
    await expect(f.phone.start()).rejects.toThrow('demo_enrollment_requires_recovery');expect(f.control.enroll).not.toHaveBeenCalled();expect(f.control.activate).not.toHaveBeenCalled();
  });
  it.each(['project','line'])('refuses an enrollment for a different %s before activation',async changed=>{
    const f=await fixture();f.control.enroll.mockResolvedValue({scope:{...f.scope,...(changed==='project'?{project_id:randomUUID()}:{line_id:randomUUID()})},credentials:{connection:'synthetic',recovery:'synthetic'}});
    await expect(f.phone.start()).rejects.toThrow();expect(f.control.activate).not.toHaveBeenCalled();
  });
});
