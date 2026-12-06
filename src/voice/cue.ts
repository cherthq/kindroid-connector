import { AudioFrame } from '@livekit/rtc-node';
import { ReadableStream } from 'node:stream/web';
import { SPEECH_SAMPLE_RATE } from './tts.js';

const FRAME_SAMPLES = SPEECH_SAMPLE_RATE / 50;
/** Two soft rising notes, 180 ms each, with short fades so the edges do not click. */
const NOTES = [
  { hz: 660, ms: 180 },
  { hz: 880, ms: 180 },
];
const PEAK = 0.12;
const FADE_MS = 12;

/**
 * A short word-free connect chime. The Mac ends a call that hears no agent audio within
 * 10 seconds of bridge_ready, and production speaks only Kindroid's words, so this tone
 * marks the connection without putting speech in the Kin's mouth.
 */
export function arrivalCueFrames(): AudioFrame[] {
  const samples: number[] = [];
  for (const note of NOTES) {
    const length = Math.round((SPEECH_SAMPLE_RATE * note.ms) / 1000);
    const fade = Math.round((SPEECH_SAMPLE_RATE * FADE_MS) / 1000);
    for (let i = 0; i < length; i += 1) {
      const envelope = Math.min(1, i / fade, (length - 1 - i) / fade);
      samples.push(Math.round(Math.sin((2 * Math.PI * note.hz * i) / SPEECH_SAMPLE_RATE) * envelope * PEAK * 32767));
    }
  }
  while (samples.length % FRAME_SAMPLES) samples.push(0);
  const frames: AudioFrame[] = [];
  for (let start = 0; start < samples.length; start += FRAME_SAMPLES) {
    frames.push(new AudioFrame(Int16Array.from(samples.slice(start, start + FRAME_SAMPLES)), SPEECH_SAMPLE_RATE, 1, FRAME_SAMPLES));
  }
  return frames;
}

export function arrivalCue(): ReadableStream<AudioFrame> {
  const frames = arrivalCueFrames();
  return new ReadableStream<AudioFrame>({
    start(controller) {
      for (const frame of frames) controller.enqueue(frame);
      controller.close();
    },
  });
}
