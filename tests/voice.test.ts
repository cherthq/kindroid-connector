import {describe,it,expect,vi} from 'vitest';
import {execFileSync} from 'node:child_process';
import {answerTurn,nativeMarker} from '../src/voice/turn.js';
import {nativeAudio} from '../src/voice/native.js';
import {CallMetrics} from '../src/voice/metrics.js';
const flush=Symbol('flush');
const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms));
describe('voice output',()=>{
 it('streams the first phrase before upstream completion',async()=>{
  let finish!:()=>void;const pending=new Promise<void>(r=>finish=r);const metrics=new CallMetrics();
  const reader=answerTurn('hello',{metrics,flush,settleMs:0,native:()=>'',reply:async function*(){yield {type:'phrase',text:'First sentence.'};await pending;yield {type:'phrase',text:'Second sentence.'};}}).getReader();
  expect((await reader.read()).value).toBe('First sentence. ');expect((await reader.read()).value).toBe(flush);
  const first=metrics.toRecord().kindroid_first_response_p50_ms;expect(first).toBeGreaterThanOrEqual(0);expect(metrics.toRecord().kindroid_p50_ms).toBeUndefined();await wait(15);
  finish();expect((await reader.read()).value).toBe('Second sentence. ');expect((await reader.read()).value).toBe(flush);expect((await reader.read()).done).toBe(true);expect(metrics.turns).toBe(1);expect(metrics.toRecord().kindroid_first_response_p50_ms).toBe(first);expect(metrics.toRecord().kindroid_p50_ms).toBeGreaterThan(first!);
 });
 it('ends silently on a provider failure without speaking a connector-written reply',async()=>{
  const metrics=new CallMetrics();const error=vi.fn();const reader=answerTurn('hello',{metrics,flush,settleMs:0,native:()=>'',onError:error,reply:async function*(){throw new Error('upstream_failure');}}).getReader();
  expect((await reader.read()).done).toBe(true);expect(error).toHaveBeenCalledOnce();expect(metrics.kindroidErrors).toBe(1);
 });
 it('holds a pending message immediately when speech resumes, without waiting for playback interruption',async()=>{
  const metrics=new CallMetrics(),pending=new AbortController();const reply=vi.fn(async function*(){yield {type:'phrase' as const,text:'Should not send.'};});const onSend=vi.fn();
  const reader=answerTurn('unfinished',{metrics,flush,settleMs:100,beforeSendSignal:pending.signal,onSend,native:()=>'',reply}).getReader();pending.abort();expect((await reader.read()).done).toBe(true);await wait(110);
  expect(reply).not.toHaveBeenCalled();expect(onSend).not.toHaveBeenCalled();expect(metrics.heldTurns).toBe(1);
 });
 it('does not abort an already dispatched Kin request when the pending-speech guard fires',async()=>{
  const metrics=new CallMetrics(),pending=new AbortController();let signal:AbortSignal|undefined;let finish!:()=>void;const delayed=new Promise<void>(r=>finish=r);
  const reader=answerTurn('complete',{metrics,flush,settleMs:0,beforeSendSignal:pending.signal,native:()=>'',reply:async function*(_text,s){signal=s;yield {type:'phrase',text:'First.'};await delayed;yield {type:'phrase',text:'Second.'};}}).getReader();
  expect((await reader.read()).value).toBe('First. ');pending.abort();expect(signal?.aborted).toBe(false);expect((await reader.read()).value).toBe(flush);finish();expect((await reader.read()).value).toBe('Second. ');expect(metrics.heldTurns).toBe(0);await reader.cancel();
 });
 it('holds interrupted speech before sending to Kindroid',async()=>{
  const metrics=new CallMetrics();const reply=vi.fn(async function*(){yield {type:'phrase' as const,text:'unused'};});
  const reader=answerTurn('half',{metrics,flush,settleMs:25,native:()=>'',reply}).getReader();await reader.cancel();await wait(35);
  expect(reply).not.toHaveBeenCalled();expect(metrics.heldTurns).toBe(1);expect(metrics.turns).toBe(0);
 });
 it('aborts playback without resending an already dispatched turn',async()=>{
  let signal:AbortSignal|undefined;let release!:()=>void;const pending=new Promise<void>(r=>release=r);const metrics=new CallMetrics();
  const reply=vi.fn(async function*(_text:string,s:AbortSignal){signal=s;yield {type:'phrase' as const,text:'First.'};await pending;yield {type:'phrase' as const,text:'Stale.'};});
  const reader=answerTurn('hello',{metrics,flush,settleMs:0,native:()=>'',reply}).getReader();await reader.read();await reader.cancel();expect(signal?.aborted).toBe(true);release();await wait(5);expect(reply).toHaveBeenCalledTimes(1);expect((await reader.read()).done).toBe(true);
 });
 it('routes native bytes to an opaque audio marker',async()=>{
  const bytes=Buffer.from('audio');const native=vi.fn(()=>nativeMarker());const reader=answerTurn('hello',{metrics:new CallMetrics(),flush,settleMs:0,native,reply:async function*(){yield {type:'audio',bytes};}}).getReader();
  expect((await reader.read()).value).toMatch(/^KINAUDIO[0-9a-f]{32}END$/);expect(native).toHaveBeenCalledWith(bytes);expect((await reader.read()).value).toBe(flush);
 });
 it('decodes MP3 in memory into mono 48kHz audio frames',async()=>{
  const mp3=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=440:duration=0.1','-f','mp3','pipe:1']);
  const reader=nativeAudio(mp3).getReader();let samples=0;while(true){const next=await reader.read();if(next.done)break;expect(next.value.sampleRate).toBe(48000);expect(next.value.channels).toBe(1);samples+=next.value.samplesPerChannel;}
  expect(samples).toBeGreaterThanOrEqual(4800);expect(samples).toBeLessThan(12000);
 });
 it('rejects invalid or oversized native audio',async()=>{
  expect(()=>nativeAudio(Buffer.alloc(4*1024*1024+1))).toThrow('invalid_audio_size');
  const reader=nativeAudio(Buffer.from('not an mp3')).getReader();await expect(reader.read()).rejects.toThrow('audio_decode_failed');
 });
});
