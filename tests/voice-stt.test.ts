import {describe,expect,it} from 'vitest';
import {llm,VAD,type VADStream} from '@livekit/agents';
import {callTurnHandling,createCallStt,quietVoiceLogs,unsentUserTurn} from '../src/voice/session.js';

class UnstartedVad extends VAD {
 label='test-local-vad';constructor(){super({updateInterval:32});}
 stream():VADStream{throw new Error('constructor_must_not_start_audio');}
}
quietVoiceLogs();
const settings={openaiApiKey:'synthetic-test-key',sttModel:'gpt-4o-mini-transcribe'};
describe('production speech recognition mode',()=>{
 it('constructs the actual installed SDK streaming recognizer without a competing cloud VAD policy',()=>{
  const stt=createCallStt({...settings,sttStreaming:true},new UnstartedVad());
  expect(stt.capabilities.streaming).toBe(true);expect(stt.capabilities.interimResults).toBe(true);
  expect(stt.turnDetection).toBeNull();expect(stt.model).toBe(settings.sttModel);expect(stt.provider).toBe('api.openai.com');
 });
 it('fails immediately if streaming is enabled without the existing local VAD',()=>{
  expect(()=>createCallStt({...settings,sttStreaming:true},undefined as unknown as VAD)).toThrow('VAD');
 });
 it.each([undefined,false])('preserves whole-segment recognition when streaming is %s',sttStreaming=>{
  const stt=createCallStt({...settings,sttStreaming},new UnstartedVad());
  expect(stt.capabilities.streaming).toBe(false);expect(stt.capabilities.interimResults).toBe(false);expect(stt.model).toBe(settings.sttModel);
  expect(()=>stt.stream()).toThrow('Streaming is not supported');
 });
});
describe('finalized caller-message safeguards with streaming recognition',()=>{
 it('combines interrupted unsent user segments and omits connector or Kin speech',()=>{
  const chat=new llm.ChatContext();chat.addMessage({role:'assistant',content:'Connector greeting'});
  const first=chat.addMessage({role:'user',content:'I was thinking',interrupted:true});chat.addMessage({role:'assistant',content:'An interrupted response'});
  const second=chat.addMessage({role:'user',content:'about tomorrow.'});
  expect(unsentUserTurn(chat,new Set())).toEqual({text:'I was thinking about tomorrow.',ids:[first.id,second.id]});
 });
 it('does not resend finalized message IDs when the context is revisited',()=>{
  const chat=new llm.ChatContext(),first=chat.addMessage({role:'user',content:'First completed turn'}),second=chat.addMessage({role:'user',content:'Second completed turn'});
  const sent=new Set([first.id,second.id]);expect(unsentUserTurn(chat,sent)).toBeUndefined();
  const next=chat.addMessage({role:'user',content:'A new turn'});expect(unsentUserTurn(chat,sent)).toEqual({text:'A new turn',ids:[next.id]});
 });
});

describe('caller turn timing controls',()=>{
 it('retains the existing baseline without competing endpoint or speculative message policies',()=>{
  expect(callTurnHandling({})).toEqual({turnDetection:'vad',endpointing:{minDelay:1200,maxDelay:3000},interruption:{enabled:true,mode:'vad'},preemptiveGeneration:{enabled:false}});
 });
 it('changes only the configured silence budget',()=>{
  const baseline=callTurnHandling({});expect(callTurnHandling({endpointDelayMs:900})).toEqual({...baseline,endpointing:{...baseline.endpointing,minDelay:900}});
 });
});
