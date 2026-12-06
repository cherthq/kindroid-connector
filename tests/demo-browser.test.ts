import {describe,it,expect} from 'vitest';
import {runInNewContext} from 'node:vm';
import {randomUUID} from 'node:crypto';
import {demoPage} from '../src/web/demo.js';

// Exercise the actual inline browser script against named SSE frames, not a separately reimplemented parser.
describe('shared demo browser transport',()=>{
 it('renders streamed text safely, recognizes completion, and sends one request ID',async()=>{
  const listeners=new Map<string,(event:{preventDefault():void})=>Promise<void>>();
  const nodes=new Map<string,any>();const bubbles:any[]=[];
  for(const key of ['#demo-chat','#message','#send','#status','#chat'])nodes.set(key,{textContent:'',value:'',disabled:false,addEventListener:(name:string,fn:any)=>listeners.set(name,fn),append:(node:any)=>bubbles.push(node)});
  nodes.get('#message').value='Hello';
  const requests:any[]=[];
  const frames=[{type:'phrase',text:'Hello'},{type:'phrase',text:'<img src=x onerror=alert(1)>'},{type:'complete'}];
  const script=demoPage('nonce').match(/<script nonce="nonce">([\s\S]*)<\/script>/)![1]!;
  runInNewContext(script,{document:{querySelector:(q:string)=>nodes.get(q),createElement:()=>({textContent:'',scrollIntoView(){}})},crypto:{randomUUID},TextDecoder,Uint8Array,fetch:async(path:string,init:any)=>{
   if(path==='/api/demo/status')return Response.json({available:true});
   requests.push(JSON.parse(init.body));
   return new Response(new ReadableStream({start(controller){for(const frame of frames)controller.enqueue(new TextEncoder().encode(`event: ${frame.type}\ndata: ${JSON.stringify(frame.type==='phrase'?{text:frame.text}:{})}\n\n`));controller.close();}}));
  }});
  await new Promise(r=>setImmediate(r));
  expect(nodes.get('#send').disabled).toBe(false);
  await listeners.get('submit')!({preventDefault(){}});
  expect(requests).toHaveLength(1);expect(requests[0]).toMatchObject({message:'Hello',requestId:expect.any(String)});
  expect(bubbles[1].textContent).toBe('Hello <img src=x onerror=alert(1)>');
  expect(bubbles[1].innerHTML).toBeUndefined();
  expect(nodes.get('#status').textContent).toContain('Reply received');
  expect(nodes.get('#message').value).toBe('');
 });
});
