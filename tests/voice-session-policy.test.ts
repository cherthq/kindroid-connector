import {EventEmitter} from 'node:events';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {llm,voice} from '@livekit/agents';
import {LiveKitVoice} from '../src/voice/session.js';
import {silentLogger} from '../src/log.js';
import {StreamingSpeech} from '../src/voice/tts.js';
const mocks=vi.hoisted(()=>({say:vi.fn(),start:vi.fn(async(_options:unknown)=>{}),instances:new Set<EventEmitter>(),sessionSettings:vi.fn(),dispose:vi.fn(async()=>{})}));
vi.mock('@livekit/rtc-node',async importOriginal=>({...await importOriginal<object>(),dispose:mocks.dispose,Room:class extends EventEmitter {
 remoteParticipants=new Map();connect=async()=>{};disconnect=async()=>{};
}}));
vi.mock('@livekit/agents-plugin-silero',()=>({VAD:{load:async()=>({capabilities:{updateInterval:32}})}}));
vi.mock('@livekit/agents',async importOriginal=>{const real=await importOriginal<typeof import('@livekit/agents')>();return {...real,voice:{...real.voice,AgentSession:class extends EventEmitter {
 constructor(settings:unknown){super();mocks.instances.add(this);mocks.sessionSettings(settings);}start=mocks.start;say=mocks.say;close=async()=>{};
}}};});
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});
describe('production speech policy',()=>{
 it('joins and greets with one word-free chime and no synthetic TTS requests, even if a notice is requested',async()=>{
  mocks.say.mockClear();mocks.start.mockClear();
  const synthesize=vi.spyOn(StreamingSpeech.prototype,'synthesize');
  const runner=new LiveKitVoice({openaiApiKey:'test-key',sttModel:'gpt-4o-mini-transcribe',ttsModel:'gpt-4o-mini-tts',ttsVoice:'coral',thinkingCueMs:1,endpointDelayMs:900,turnSettleMs:100},silentLogger);
  const call=runner.start({callId:'test',livekitUrl:'wss://media.example',agentToken:'synthetic',bridgeIdentity:'bridge',greeting:'',reply:async function*(){}});
  try {
   call.greet();call.notice('This connector line must never be synthesized.');await call.joined;await vi.waitFor(()=>expect(mocks.start).toHaveBeenCalledOnce());
   call.greet();call.notice('Another status.');
   // The chime is pre-made audio with no words, so the Mac hears agent audio before the caller speaks.
   expect(synthesize).not.toHaveBeenCalled();expect(mocks.say).toHaveBeenCalledOnce();
   expect(mocks.say).toHaveBeenCalledWith('',expect.objectContaining({audio:expect.anything(),addToChatCtx:false,allowInterruptions:true}));
   expect(mocks.sessionSettings).toHaveBeenLastCalledWith(expect.objectContaining({turnHandling:expect.objectContaining({turnDetection:'vad',endpointing:{minDelay:900,maxDelay:3000},preemptiveGeneration:{enabled:false}})}));
   expect(call.metrics()).toMatchObject({turns:0,notices:0});
  } finally {await call.end('test_finished');await runner.close();}
 });
});

describe('caller speech restarts before the real Kindroid send',()=>{
 it('cancels a pending partial turn on the actual session event and merges it once into the next final message',async()=>{
  mocks.start.mockClear();mocks.instances.clear();
  const reply=vi.fn(async function*(_text:string,_signal:AbortSignal){yield {type:'phrase' as const,text:'Kin response.'};});
  const runner=new LiveKitVoice({openaiApiKey:'test-key',sttModel:'gpt-4o-mini-transcribe',ttsModel:'gpt-4o-mini-tts',ttsVoice:'coral',thinkingCueMs:0,endpointDelayMs:900,turnSettleMs:100},silentLogger);
  const call=runner.start({callId:'restart',livekitUrl:'wss://media.example',agentToken:'synthetic',bridgeIdentity:'bridge',greeting:'',reply});
  try {
   await call.joined;await vi.waitFor(()=>expect(mocks.start).toHaveBeenCalledOnce());
   const agent=(mocks.start.mock.calls[0]![0] as {agent:voice.Agent}).agent;
   const session=[...mocks.instances][0]!;const context=new llm.ChatContext();context.addMessage({role:'user',content:'I was thinking'});
   vi.useFakeTimers();
   const first=await agent.llmNode(context,agent.toolCtx,{});expect(first).not.toBeNull();const reader=first!.getReader();
   await vi.advanceTimersByTimeAsync(50);
   session.emit(voice.AgentSessionEventTypes.UserStateChanged,{newState:'speaking',oldState:'listening',createdAt:Date.now()});
   expect((await reader.read()).done).toBe(true);await vi.advanceTimersByTimeAsync(150);expect(reply).not.toHaveBeenCalled();
   context.addMessage({role:'user',content:'about tomorrow.'});
   session.emit(voice.AgentSessionEventTypes.UserStateChanged,{newState:'listening',oldState:'speaking',createdAt:Date.now()});
   const next=await agent.llmNode(context,agent.toolCtx,{});const nextReader=next!.getReader();await vi.advanceTimersByTimeAsync(100);
   expect(reply).toHaveBeenCalledTimes(1);expect(reply.mock.calls[0]![0]).toBe('I was thinking about tomorrow.');
   while(!(await nextReader.read()).done){}
   expect(await agent.llmNode(context,agent.toolCtx,{})).toBeNull();
   expect(call.metrics()).toMatchObject({turns:1,held_turns:1});
  } finally {await call.end('test_finished');await runner.close();}
 });
});
