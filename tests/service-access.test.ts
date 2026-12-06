import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readConfig } from '../src/config.js';
import { createService } from '../src/service.js';
import { MemoryStore } from '../src/store.js';
import { Sealer, fieldAad } from '../src/seal.js';
import { silentLogger } from '../src/log.js';
import type { Binding } from '../src/models.js';

const mocks=vi.hoisted(()=>({voiceSettings:vi.fn(),prewarm:vi.fn(async()=>{}),close:vi.fn(async()=>{}),startRelay:vi.fn(),stopRelay:vi.fn()}));
vi.mock('../src/voice/session.js',()=>({LiveKitVoice:class {constructor(settings:unknown){mocks.voiceSettings(settings);}prewarm=mocks.prewarm;close=mocks.close;}}));
vi.mock('../src/chert/relay.js',()=>({RelayConnection:class {on(){return this;}start=mocks.startRelay;stop=mocks.stopRelay;}}));
const env={PUBLIC_ORIGIN:'https://kindroid.example',CHERT_KINDROID_CLIENT_SECRET:'synthetic-client-credential-'.repeat(2),DATABASE_URL:'postgres://unused',SEAL_KEY:Buffer.alloc(32,5).toString('base64'),LIVEKIT_URL:'wss://media.example',LIVEKIT_API_KEY:'synthetic',LIVEKIT_API_SECRET:'synthetic',OPENAI_API_KEY:'synthetic'};
const services:Array<ReturnType<typeof createService>>=[];
beforeEach(()=>vi.clearAllMocks());
afterEach(async()=>{for(const s of services.splice(0))await s.stop();vi.useRealTimers();});
async function fixture(callsEnabled:boolean,pilot:boolean){
 const projectId=randomUUID();const config=readConfig({...env,SETUP_ENABLED:'true',CALLS_ENABLED:String(callsEnabled),PILOT_PROJECT_IDS:pilot?projectId:''});
 const store=new MemoryStore();const seal=new Sealer(new Map([[1,Buffer.alloc(32,5)]]));const id=randomUUID();
 const binding:Binding={id,projectId,projectName:'Test',lineId:randomUUID(),status:'ready',grant:'synthetic',phone:'synthetic',line:'synthetic',ownerDigest:'synthetic',voice:'connector',pairingGeneration:1,updatedAt:Date.now(),connection:seal.seal('synthetic-relay-credential',fieldAad(id,'connection')),scope:{project_id:projectId,line_id:randomUUID(),binding_id:randomUUID(),binding_epoch:1,instance_id:randomUUID(),connection_generation:1,session_mode:'byor'}};
 await store.put('bindings',binding);
 const service=createService(config,store,silentLogger);services.push(service);
 return {service,store,binding};
}
describe('public setup and supervised call runtime',()=>{
 it.each([undefined,'false','true'])('passes the explicit realtime STT rollout setting %s into the voice runner',flag=>{
  const config=readConfig({...env,...(flag?{VOICE_STT_STREAMING:flag}:{})});const service=createService(config,new MemoryStore(),silentLogger);services.push(service);
  expect(mocks.voiceSettings).toHaveBeenCalledWith(expect.objectContaining({sttStreaming:flag==='true',sttModel:'gpt-4o-mini-transcribe'}));
 });
 it.each([[undefined,undefined,1200,350],['900','100',900,100],['1200','0',1200,0]])('passes endpoint %s and settle %s into the actual voice service', (endpoint,settle,expectedEndpoint,expectedSettle)=>{
  const config=readConfig({...env,...(endpoint!==undefined?{VOICE_ENDPOINT_DELAY_MS:String(endpoint)}:{}),...(settle!==undefined?{VOICE_TURN_SETTLE_MS:String(settle)}:{})});
  const service=createService(config,new MemoryStore(),silentLogger);services.push(service);
  expect(mocks.voiceSettings).toHaveBeenCalledWith(expect.objectContaining({endpointDelayMs:expectedEndpoint,turnSettleMs:expectedSettle}));
 });
 it.each([['VOICE_ENDPOINT_DELAY_MS','0'],['VOICE_ENDPOINT_DELAY_MS','549'],['VOICE_ENDPOINT_DELAY_MS','3001'],['VOICE_ENDPOINT_DELAY_MS','900.5'],['VOICE_TURN_SETTLE_MS','-1'],['VOICE_TURN_SETTLE_MS','1001'],['VOICE_TURN_SETTLE_MS','NaN']])('rejects unsafe timing %s=%s',(key,value)=>{
  expect(()=>readConfig({...env,[key]:value})).toThrow(key);
 });
 it.each(['yes','1','TRUE'])('rejects ambiguous realtime STT flag %s',value=>{expect(()=>readConfig({...env,VOICE_STT_STREAMING:value})).toThrow('VOICE_STT_STREAMING');});
 it('defaults all runtime flags off and rejects ambiguous setup flag values',()=>{
  expect(readConfig(env)).toMatchObject({SETUP_ENABLED:'false',CALLS_ENABLED:'false',OUTBOUND_ENABLED:'false',PILOT_PROJECT_IDS:''});
  expect(()=>readConfig({...env,SETUP_ENABLED:'yes'})).toThrow('SETUP_ENABLED');
 });
 it.each([[false,false],[false,true],[true,false]])('serves setup without relay or voice allocation when calls=%s and pilot=%s',async(calls,pilot)=>{
  const f=await fixture(calls,pilot);await f.service.start();
  expect((await f.service.app.request('/ready')).status).toBe(200);
  expect(await f.service.setup.status()).toMatchObject({setupAvailable:true});
  expect(mocks.startRelay).not.toHaveBeenCalled();expect(mocks.prewarm).not.toHaveBeenCalled();
 });
 it('starts relay only for the call pilot and removes a holder whose project is no longer eligible',async()=>{
  vi.useFakeTimers();const f=await fixture(true,true);await f.service.start();
  expect(mocks.prewarm).toHaveBeenCalledOnce();expect(mocks.startRelay).toHaveBeenCalledOnce();
  await f.store.mutate<Binding>('bindings',f.binding.id,b=>({...b,projectId:randomUUID()}));
  await vi.advanceTimersByTimeAsync(5000);
  expect(mocks.stopRelay).toHaveBeenCalledOnce();expect(mocks.startRelay).toHaveBeenCalledOnce();
 });
});
