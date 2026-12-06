import { ReadableStream } from 'node:stream/web';
import { randomUUID } from 'node:crypto';
import type { CallMetrics } from './metrics.js';
import { speakable } from './speech.js';
export type VoiceReply={type:'phrase';text:string}|{type:'audio';bytes:Buffer};
export interface TurnOptions<F>{
 reply(text:string,signal:AbortSignal):AsyncIterable<VoiceReply>;
 flush:F;metrics:CallMetrics;settleMs?:number;onSend?():void;
 beforeSendSignal?:AbortSignal;
 native(bytes:Buffer):string;onResponse?():void;onError?():void;
}
/** The source continues reconciling upstream work after cancellation; playback stops immediately. */
export function answerTurn<F>(text:string,options:TurnOptions<F>):ReadableStream<string|F>{
 let open=true;let sent=false;let timer:ReturnType<typeof setTimeout>|undefined;let removePendingListener=()=>{};const abort=new AbortController();
 return new ReadableStream<string|F>({
  start(controller){
   const push=(v:string|F)=>{if(open)controller.enqueue(v);};
   const cancelPending=()=>{if(!open||sent)return;open=false;clearTimeout(timer);removePendingListener();options.metrics.heldTurns++;controller.close();};
   if(options.beforeSendSignal){const signal=options.beforeSendSignal;signal.addEventListener('abort',cancelPending,{once:true});removePendingListener=()=>signal.removeEventListener('abort',cancelPending);if(signal.aborted){cancelPending();return;}}
   const send=async()=>{
    if(!open)return;removePendingListener();sent=true;options.onSend?.();options.metrics.turns++;const started=performance.now();let responded=false;
    const response=()=>{if(!responded){responded=true;options.metrics.addFirstKindroidResponse(performance.now()-started);}options.onResponse?.();};
    try{for await(const event of options.reply(text,abort.signal)){
      if(!open)break;
      if(event.type==='phrase'){const words=speakable(event.text);if(words){response();push(words+' ');push(options.flush);}}
      else {response();push(options.native(event.bytes));push(options.flush);}
     }options.metrics.addKindroid(performance.now()-started);
    }catch{options.onError?.();options.metrics.kindroidErrors++;}
    finally{if(open){open=false;controller.close();}}
   };
   timer=setTimeout(()=>void send(),options.settleMs??350);
  },cancel(){if(!open)return;open=false;clearTimeout(timer);removePendingListener();abort.abort();if(!sent)options.metrics.heldTurns++;}
 });
}
export const nativeMarker=()=>`KINAUDIO${randomUUID().replaceAll('-','')}END`;
