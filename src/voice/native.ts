import { spawn } from 'node:child_process';
import { ReadableStream } from 'node:stream/web';
import { AudioFrame } from '@livekit/rtc-node';
/** MP3 only; bounded input, no file/network protocols, mono 48 kHz PCM frames. */
export function nativeAudio(bytes: Buffer): ReadableStream<AudioFrame> {
 if(!bytes.length||bytes.length>4*1024*1024)throw new Error('invalid_audio_size');
 let proc: ReturnType<typeof spawn>|undefined; let closed=false;
 return new ReadableStream<AudioFrame>({
  start(controller){
   proc=spawn('ffmpeg',['-v','error','-protocol_whitelist','pipe','-f','mp3','-i','pipe:0','-f','s16le','-ac','1','-ar','48000','pipe:1'],{stdio:['pipe','pipe','pipe']});
   const child=proc;child.stderr?.resume();child.stdin?.on('error',()=>{});child.stdin?.end(bytes);
   let pending=Buffer.alloc(0);let count=0;
   const timeout=setTimeout(()=>{child.kill('SIGKILL');},20_000);timeout.unref();
   child.on('error',()=>{if(!closed){closed=true;controller.error(new Error('audio_decode_failed'));}clearTimeout(timeout);});
   child.stdout?.on('data',(chunk:Buffer)=>{
    if(closed)return;pending=Buffer.concat([pending,chunk]);
    while(pending.length>=1920){const pcm=Int16Array.from({length:960},(_,i)=>pending.readInt16LE(i*2));pending=pending.subarray(1920);controller.enqueue(new AudioFrame(pcm,48000,1,960));count++;if(count>15_000){closed=true;child.kill('SIGKILL');controller.error(new Error('audio_too_long'));break;}}
   });
   child.on('close',code=>{clearTimeout(timeout);if(closed)return;closed=true;if(code!==0||(!count&&!pending.length)){controller.error(new Error('audio_decode_failed'));return;}if(pending.length>=2){const n=Math.floor(pending.length/2);controller.enqueue(new AudioFrame(Int16Array.from({length:n},(_,i)=>pending.readInt16LE(i*2)),48000,1,n));}controller.close();});
  },cancel(){closed=true;proc?.kill('SIGKILL');}
 });
}
