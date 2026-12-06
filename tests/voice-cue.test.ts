import { describe, expect, it } from 'vitest';
import { arrivalCueFrames } from '../src/voice/cue.js';
import { SPEECH_SAMPLE_RATE } from '../src/voice/tts.js';

describe('word-free connect chime',()=>{
 it('is audible to the bridge check, short, and framed for the speech output',()=>{
  const frames=arrivalCueFrames();const samples=frames.flatMap(f=>Array.from(f.data));
  expect(frames.every(f=>f.sampleRate===SPEECH_SAMPLE_RATE&&f.channels===1&&f.samplesPerChannel===SPEECH_SAMPLE_RATE/50)).toBe(true);
  const seconds=samples.length/SPEECH_SAMPLE_RATE;expect(seconds).toBeGreaterThan(0.3);expect(seconds).toBeLessThan(0.5);
  const rms=Math.sqrt(samples.reduce((sum,v)=>sum+(v/32768)**2,0)/samples.length);
  // The Mac's post-activation check treats audio above about 0.0001 as audible; stay far above it but soft.
  expect(rms).toBeGreaterThan(0.01);expect(Math.max(...samples.map(Math.abs))).toBeLessThan(0.15*32768);
  expect(Math.abs(samples[0]!)).toBeLessThan(200);expect(Math.abs(samples.at(-1)!)).toBeLessThan(200);
 });
});
