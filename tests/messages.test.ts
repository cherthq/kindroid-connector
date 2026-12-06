import { describe, expect, it, vi } from 'vitest';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { Messages, type MessageJob } from '../src/messages.js';
import { MemoryStore } from '../src/store.js';
import { Sealer, fieldAad } from '../src/seal.js';
import type { Binding, CallRecord } from '../src/models.js';
import type { SetupService } from '../src/setup.js';
import { TurnService } from '../src/kindroid/turns.js';
import { ChertControl,ChertError } from '../src/chert/control.js';
import {DemoControl} from '../src/chert/demo-control.js';
import { silentLogger } from '../src/log.js';

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
async function until(check: () => boolean | Promise<boolean>) { for (let i=0;i<100;i++){if(await check())return;await new Promise(r=>setImmediate(r));}throw new Error('test_condition_not_reached'); }
async function fixture() {
  const store = new MemoryStore(); const seal = new Sealer(new Map([[1,Buffer.alloc(32,8)]])); const id = randomUUID();
  const binding: Binding = { id, projectId: randomUUID(), projectName: 'Synthetic', lineId: randomUUID(), grant: 'sealed-grant', phone: 'sealed-phone', line: 'sealed-line', ownerDigest: 'owner', status:'setup', voice:'connector', pairingGeneration:1, updatedAt:Date.now(), kinId:'synthetic-kin', pairing:{appToken:'sealed-token',tokenDigest:'digest',privateKey:'sealed-key',publicKey:'public-key',expiresAt:Date.now()+60000,appInstanceId:randomUUID(),webhook:'sealed-webhook'} };
  await store.put('bindings',binding);
  const item = {id:randomUUID(),text:'Synthetic incoming message.',created_at:new Date().toISOString(),cursor:'9007199254740993'};
  const control = {
    messages:vi.fn(async (_token:string,cursor?:string)=>({items:cursor===item.cursor?[]:[item],next_cursor:item.cursor})),
    sendMessage:vi.fn<SetupService['control']['sendMessage']>(async ()=>({id:randomUUID(),state:'sent'})),
  };
  const setup = {control,token:vi.fn(async (_id:string)=>'scoped-access')};
  const outcomes = new Map<string,Awaited<ReturnType<TurnService['messageResult']>>>();
  const turns = {
    messageResult:vi.fn(async (_binding:string,id:string)=>outcomes.get(id)),
    streamMessage:vi.fn(async function* (_binding:string,id:string,_text:string,_signal:AbortSignal) { outcomes.set(id,{state:'complete',text:'Synthetic Kin reply.'});yield {type:'phrase' as const,text:'Synthetic Kin reply.'}; }),
  };
  const make = () => new Messages(store,seal,setup as unknown as SetupService,turns as unknown as TurnService,silentLogger);
  const worker = make();
  const process = () => worker.process(id,new AbortController().signal);
  const saved = () => store.get<Binding>('bindings',id);
  const job = async () => (await store.list<MessageJob>('messages'))[0]!;
  async function pendingReply() {
    const mid=randomUUID(); await store.put<MessageJob>('messages',{id:mid,bindingId:id,generation:1,inboundId:item.id,cursor:item.cursor,text:seal.seal(item.text,fieldAad(mid,'text')),reply:seal.seal('Recovered reply.',fieldAad(mid,'reply')),state:'sending',createdAt:Date.now()});
    await store.mutate<Binding>('bindings',id,b=>({...b,pendingMessageId:mid})); return mid;
  }
  return {store,seal,binding,item,control,setup,turns,outcomes,make,worker,process,saved,job,pendingReply};
}

describe('durable Kindroid message worker',()=>{
  it('does not let the sponsored demo worker process an existing private customer job',async()=>{
    const f=await fixture();const id=await f.pendingReply();
    await f.store.mutate<MessageJob>('messages',id,row=>{delete row.reply;row.state='queued';return row;});
    const demoWorker=new Messages(f.store,f.seal,f.setup as unknown as SetupService,f.turns as unknown as TurnService,silentLogger,randomUUID());
    await demoWorker.process(f.binding.id,new AbortController().signal);
    expect(f.turns.streamMessage).not.toHaveBeenCalled();expect(f.control.sendMessage).not.toHaveBeenCalled();expect(f.setup.token).not.toHaveBeenCalled();
    expect((await f.job()).state).toBe('queued');
  });
  it('does not let the ordinary customer worker process a shared demo binding with stale customer fields',async()=>{
    const f=await fixture();await f.store.mutate<Binding>('bindings',f.binding.id,b=>({...b,kind:'shared-demo'}));
    await f.process();expect(f.control.messages).not.toHaveBeenCalled();expect(f.turns.streamMessage).not.toHaveBeenCalled();
  });
  it('delivers once, advances exact cursors only after delivery, and erases job content',async()=>{
    const f=await fixture();await f.process();await f.process();
    const job=await f.job();expect(f.turns.streamMessage).toHaveBeenCalledOnce();expect(f.control.sendMessage).toHaveBeenCalledOnce();
    expect(f.control.sendMessage).toHaveBeenCalledWith('scoped-access','Synthetic Kin reply.',f.item.id,job.id);
    expect((await f.saved())?.messageCursor).toBe(f.item.cursor);expect((await f.saved())?.pendingMessageId).toBeUndefined();
    expect(job).toMatchObject({state:'sent',text:''});expect(job.reply).toBeUndefined();
  });
  it('serializes overlapping ticks for the same binding',async()=>{
    const f=await fixture();const page=deferred<Awaited<ReturnType<typeof f.control.messages>>>();f.control.messages.mockImplementation(()=>page.promise);
    await f.worker.tick();await f.worker.tick();await until(()=>f.control.messages.mock.calls.length===1);
    page.resolve({items:[f.item],next_cursor:f.item.cursor});await until(async()=>(await f.saved())?.messageCursor===f.item.cursor);
    await f.worker.stop();expect(f.control.messages).toHaveBeenCalledOnce();expect(f.turns.streamMessage).toHaveBeenCalledOnce();
  });
  it('retries a lost Chert delivery response with the same key without another Kin send',async()=>{
    const f=await fixture();f.control.sendMessage.mockRejectedValueOnce(new Error('ambiguous_transport'));
    await expect(f.process()).rejects.toThrow('ambiguous_transport');const first=await f.job();
    expect(first.state).toBe('sending');expect(first.text).not.toContain(f.item.text);expect(first.reply).not.toContain('Synthetic Kin reply.');expect((await f.saved())?.messageCursor).toBeUndefined();
    await f.make().process(f.binding.id,new AbortController().signal);
    expect(f.turns.streamMessage).toHaveBeenCalledOnce();expect(f.control.sendMessage).toHaveBeenCalledTimes(2);
    expect(f.control.sendMessage.mock.calls.map(call=>call[3])).toEqual([first.id,first.id]);expect((await f.saved())?.messageCursor).toBe(f.item.cursor);
  });
  it('recovers a completed durable Kin reply without dispatching again',async()=>{
    const f=await fixture();const id=await f.pendingReply();
    await f.make().process(f.binding.id,new AbortController().signal);
    expect(f.control.messages).not.toHaveBeenCalled();expect(f.turns.streamMessage).not.toHaveBeenCalled();
    expect(f.control.sendMessage).toHaveBeenCalledWith('scoped-access','Recovered reply.',f.item.id,id);
  });
  it('holds ambiguous Kin sends without advancing delivery or retrying the chat mutation',async()=>{
    const f=await fixture();f.turns.streamMessage.mockImplementation(async function*(_binding,id){f.outcomes.set(id,{state:'uncertain'});throw new Error('ambiguous_kin');});
    await f.process();await f.make().process(f.binding.id,new AbortController().signal);
    expect((await f.job()).state).toBe('uncertain');expect(f.turns.streamMessage).toHaveBeenCalledOnce();expect(f.control.sendMessage).not.toHaveBeenCalled();expect((await f.saved())?.messageCursor).toBeUndefined();
  });
  it.each(['disabled','disconnected','unpaired','active-call'])('does no upstream work when %s',async reason=>{
    const f=await fixture();
    if(reason==='active-call')await f.store.put('calls',{id:randomUUID(),bindingId:f.binding.id,terminal:false});
    else await f.store.mutate<Binding>('bindings',f.binding.id,b=>{if(reason==='disabled')b.messagingEnabled=false;if(reason==='disconnected')b.status='disconnected';if(reason==='unpaired')delete b.pairing!.appInstanceId;return b;});
    await f.process();expect(f.control.messages).not.toHaveBeenCalled();expect(f.turns.streamMessage).not.toHaveBeenCalled();expect(f.control.sendMessage).not.toHaveBeenCalled();
  });
  it.each(['pending','dispatching'] as const)('keeps %s delivery pending and reuses the same key',async state=>{
    const f=await fixture();const outboundId=randomUUID();f.control.sendMessage.mockResolvedValueOnce({id:outboundId,state});
    await f.process();const job=await f.job();expect(job).toMatchObject({state:'sending',outboundId});expect(job.reply).toBeTruthy();expect((await f.saved())?.messageCursor).toBeUndefined();
    await f.make().process(f.binding.id,new AbortController().signal);
    expect(f.control.sendMessage.mock.calls.map(c=>c[3])).toEqual([job.id,job.id]);expect(f.turns.streamMessage).toHaveBeenCalledOnce();expect((await f.saved())?.messageCursor).toBe(f.item.cursor);
  });
  it.each(['unknown','cancelled'] as const)('holds %s delivery without claiming receipt or automatically resending',async state=>{
    const f=await fixture();const outboundId=randomUUID();f.control.sendMessage.mockResolvedValue({id:outboundId,state});
    await f.process();await f.make().process(f.binding.id,new AbortController().signal);
    const job=await f.job();expect(job).toMatchObject({state:state==='unknown'?'delivery_uncertain':'failed',outboundId});
    expect(job.reply).toBeTruthy();expect(job.text).toBeTruthy();expect((await f.saved())?.messageCursor).toBeUndefined();
    expect(f.control.sendMessage).toHaveBeenCalledOnce();expect(f.turns.streamMessage).toHaveBeenCalledOnce();
  });
  it('holds a reply over the Chert 4000-character limit without truncation or cursor advancement',async()=>{
    const f=await fixture();f.turns.streamMessage.mockImplementation(async function*(_binding,id){f.outcomes.set(id,{state:'complete',text:'x'.repeat(4001)});});
    await f.process();await f.process();expect((await f.job()).state).toBe('failed');expect(f.control.sendMessage).not.toHaveBeenCalled();expect(f.turns.streamMessage).toHaveBeenCalledOnce();expect((await f.saved())?.messageCursor).toBeUndefined();
  });
  it.each(['stop','disconnect'])('does not queue a slow poll after worker %s',async action=>{
    const f=await fixture();const page=deferred<Awaited<ReturnType<typeof f.control.messages>>>();f.control.messages.mockImplementation(()=>page.promise);
    await f.worker.tick();await until(()=>f.control.messages.mock.calls.length===1);
    const ending=action==='stop'?f.worker.stop():f.worker.disconnect(f.binding.id);page.resolve({items:[f.item],next_cursor:f.item.cursor});await ending;
    expect(await f.store.list('messages')).toHaveLength(0);expect(f.turns.streamMessage).not.toHaveBeenCalled();expect(f.control.sendMessage).not.toHaveBeenCalled();
  });
  it('runs real signed TurnService dispatch once and recovers its sealed reply after delivery retry',async()=>{
    const f=await fixture();const {privateKey,publicKey}=generateKeyPairSync('ed25519');const appToken='synthetic-app-token';
    await f.store.mutate<Binding>('bindings',f.binding.id,b=>({...b,pairing:{...b.pairing!,appToken:f.seal.seal(appToken,fieldAad(b.id,'appToken')),tokenDigest:f.seal.digest(appToken,'app-token'),privateKey:f.seal.seal(privateKey.export({format:'pem',type:'pkcs8'}).toString(),fieldAad(b.id,'privateKey')),publicKey:publicKey.export({format:'pem',type:'spki'}).toString(),webhook:f.seal.seal('https://in.kinusercontent.com/synthetic',fieldAad(b.id,'webhook'))}}));
    const network=vi.fn<typeof fetch>(async(_url,init)=>{
      const envelope=JSON.parse(String(init?.body));const payload=JSON.parse(Buffer.from(envelope.payload,'base64url').toString());
      const identity={bindingId:f.binding.id,callId:payload.turnId,kinId:f.binding.kinId!,appInstanceId:f.binding.pairing!.appInstanceId!,generation:1};
      await turns.claim('Bearer '+appToken,payload.turnId,identity);
      await turns.event('Bearer '+appToken,payload.turnId,{...identity,sequence:0,type:'phrase',text:'Durable real turn.'});
      await turns.event('Bearer '+appToken,payload.turnId,{...identity,sequence:1,type:'complete'});return new Response(null,{status:202});
    });
    const turns=new TurnService({store:f.store,seal:f.seal,fetch:network});
    const make=()=>new Messages(f.store,f.seal,f.setup as unknown as SetupService,turns,silentLogger);
    try{
      f.control.sendMessage.mockRejectedValueOnce(new Error('lost_receipt'));
      await expect(make().process(f.binding.id,new AbortController().signal)).rejects.toThrow('lost_receipt');
      expect((await f.store.list('turns'))[0]?.reply).toBeTruthy();
      await make().process(f.binding.id,new AbortController().signal);
      expect((await f.store.list('turns'))[0]?.reply).toBeUndefined();
      expect(network).toHaveBeenCalledOnce();expect(f.control.sendMessage).toHaveBeenCalledTimes(2);expect((await f.saved())?.messageCursor).toBe(f.item.cursor);
      expect(JSON.stringify(await f.store.list('turns'))).not.toContain('Durable real turn.');expect(await f.store.list('calls')).toEqual([]);
    }finally{await turns.close();}
  });
  it('does not enqueue a message returned after disconnect',async()=>{
    const f=await fixture();const page=deferred<Awaited<ReturnType<typeof f.control.messages>>>();f.control.messages.mockImplementation(()=>page.promise);
    const work=f.process();await until(()=>f.control.messages.mock.calls.length===1);
    await f.store.mutate<Binding>('bindings',f.binding.id,b=>({...b,status:'disconnecting'}));page.resolve({items:[f.item],next_cursor:f.item.cursor});await work;
    expect(await f.store.list('messages')).toHaveLength(0);expect(f.turns.streamMessage).not.toHaveBeenCalled();
  });
  it.each(['disconnect','active-call','new-pairing'])('rechecks %s after waiting for the delivery credential',async reason=>{
    const f=await fixture();await f.pendingReply();const token=deferred<string>();f.setup.token.mockImplementation(()=>token.promise);
    const work=f.process();await until(()=>f.setup.token.mock.calls.length===1);
    if(reason==='active-call')await f.store.put<CallRecord>('calls',{id:randomUUID(),bindingId:f.binding.id,terminal:false} as CallRecord);
    else await f.store.mutate<Binding>('bindings',f.binding.id,b=>({...b,...(reason==='disconnect'?{status:'disconnecting' as const}:{pairingGeneration:2})}));
    token.resolve('late-access');await work;
    expect(f.control.sendMessage).not.toHaveBeenCalled();expect((await f.saved())?.messageCursor).toBeUndefined();
  });
});

describe('Chert message delivery response contract',()=>{
  it.each(['sent','pending','dispatching','unknown','cancelled'] as const)('preserves the %s state instead of treating any HTTP success as delivery',async state=>{
    const receipt={id:randomUUID(),state};const network=vi.fn<typeof fetch>(async()=>new Response(JSON.stringify({data:receipt})));
    const control=new ChertControl('https://chert.example',network,'synthetic-client-secret'.repeat(2));
    expect(await control.sendMessage('fka_'+'x'.repeat(43),'Reply',randomUUID(),randomUUID())).toEqual(receipt);
  });
  it('rejects a malformed successful delivery receipt',async()=>{
    const control=new ChertControl('https://chert.example',async()=>new Response(JSON.stringify({data:{ok:true}})),'synthetic-client-secret'.repeat(2));
    await expect(control.sendMessage('fka_'+'x'.repeat(43),'Reply',randomUUID(),randomUUID())).rejects.toThrow();
  });
});

async function demoFixture(){
  const f=await fixture();await f.store.mutate<Binding>('bindings',f.binding.id,b=>({...b,kind:'shared-demo',status:'ready',grant:'',pairing:undefined,messagingEnabled:true,scope:{project_id:b.projectId,line_id:b.lineId,binding_id:randomUUID(),binding_epoch:1,instance_id:randomUUID(),connection_generation:1,session_mode:'byor'},connection:'sealed-connection'}));
  const item={...f.item,state:'received' as const,session_id:randomUUID()};
  const messages=vi.fn<DemoControl['messages']>(async()=>({items:[item],next_cursor:item.cursor}));
  const setup={...f.setup,control:{...f.control,messages}};
  const worker=new Messages(f.store,f.seal,setup as unknown as SetupService,f.turns as unknown as TurnService,silentLogger,f.binding.id);
  return {...f,item,messages,worker,process:()=>worker.process(f.binding.id,new AbortController().signal)};
}
describe('expired sponsored demo inbox work',()=>{
  it('advances a cancelled receipt with an audit tombstone and never sends it to the Kin',async()=>{
    const f=await demoFixture();f.messages.mockResolvedValue({items:[{...f.item,state:'cancelled',text:''}],next_cursor:f.item.cursor});
    await f.process();expect(await f.job()).toMatchObject({state:'skipped',text:'',reason:'guest_session_ended',resolution:{action:'skip'}});
    expect((await f.saved())?.messageCursor).toBe(f.item.cursor);expect(f.turns.streamMessage).not.toHaveBeenCalled();expect(f.control.sendMessage).not.toHaveBeenCalled();
  });
  it('revalidates a queued receipt after a call ends and skips an expired guest before Kin dispatch',async()=>{
    const f=await demoFixture();const id=await f.pendingReply();await f.store.mutate<MessageJob>('messages',id,row=>{delete row.reply;row.state='queued';return row;});
    const callId=randomUUID();await f.store.put('calls',{id:callId,bindingId:f.binding.id,terminal:false});await f.process();expect(f.messages).not.toHaveBeenCalled();
    await f.store.delete('calls',callId);f.messages.mockResolvedValue({items:[{...f.item,state:'cancelled',text:''}],next_cursor:f.item.cursor});await f.process();
    expect(f.messages).toHaveBeenCalledOnce();expect(f.turns.streamMessage).not.toHaveBeenCalled();expect(f.control.sendMessage).not.toHaveBeenCalled();expect((await f.job()).state).toBe('skipped');
  });
  it('does not send a queued message when its current receipt cannot be revalidated',async()=>{
    const f=await demoFixture();const id=await f.pendingReply();await f.store.mutate<MessageJob>('messages',id,row=>{delete row.reply;row.state='queued';return row;});
    f.messages.mockResolvedValue({items:[],next_cursor:'0'});await f.process();
    expect(f.turns.streamMessage).not.toHaveBeenCalled();expect((await f.job()).state).toBe('queued');expect((await f.saved())?.messageCursor).toBeUndefined();
  });
  it('erases only the matching direct reply on authoritative expired-session delivery rejection',async()=>{
    const f=await demoFixture();const id=await f.pendingReply();await f.store.put('turns',{id,bindingId:f.binding.id,purpose:'message',transport:'direct-demo',state:'complete',reply:f.seal.seal('Recovered reply.',fieldAad(id,'reply'))});
    f.control.sendMessage.mockRejectedValue(new ChertError('forbidden',410,'kindroid_demo_session_expired'));await f.process();
    expect((await f.job()).state).toBe('skipped');expect((await f.job()).reply).toBeUndefined();expect((await f.store.get('turns',id))?.reply).toBeUndefined();
    expect((await f.saved())?.messageCursor).toBe(f.item.cursor);expect(f.turns.streamMessage).not.toHaveBeenCalled();
  });
  it('does not mistake another HTTP410 for authoritative guest cancellation',async()=>{
    const f=await demoFixture();await f.pendingReply();f.control.sendMessage.mockRejectedValue(new ChertError('forbidden',410,'other_failure'));
    await expect(f.process()).rejects.toThrow();expect((await f.job()).state).toBe('sending');expect((await f.job()).reply).toBeTruthy();expect((await f.saved())?.messageCursor).toBeUndefined();
  });
  it('responds to oversized incoming text without passing it to Kindroid',async()=>{
    const f=await demoFixture();f.messages.mockResolvedValue({items:[{...f.item,text:'x'.repeat(4001)}],next_cursor:f.item.cursor});await f.process();
    expect(f.turns.streamMessage).not.toHaveBeenCalled();expect(f.control.sendMessage).toHaveBeenCalledOnce();expect(f.control.sendMessage.mock.calls[0]?.[1]).toContain('shorter message');expect((await f.job()).state).toBe('sent');
  });
});
describe('shared demo keeps serving other visitors after one text fails',()=>{
  // Unlike the base demo fixture, this inbox respects the cursor, so a second pass sees no new text.
  async function demoInbox(){const f=await demoFixture();f.messages.mockImplementation(async(_token,cursor)=>({items:cursor===f.item.cursor?[]:[f.item],next_cursor:f.item.cursor}));return f;}
  it('skips an uncertain Kin result for one visitor without resending it',async()=>{
    const f=await demoInbox();f.turns.streamMessage.mockImplementation(async function*(_binding,id){f.outcomes.set(id,{state:'uncertain'});throw new Error('ambiguous_kin');});
    await f.process();await f.process();
    expect((await f.job())).toMatchObject({state:'skipped',reason:'kin_uncertain'});expect((await f.saved())?.messageCursor).toBe(f.item.cursor);expect((await f.saved())?.pendingMessageId).toBeUndefined();
    expect(f.turns.streamMessage).toHaveBeenCalledOnce();expect(f.control.sendMessage).not.toHaveBeenCalled();
  });
  it('skips a reply Chert cannot carry instead of holding the shared slot',async()=>{
    const f=await demoInbox();f.turns.streamMessage.mockImplementation(async function*(_binding,id){f.outcomes.set(id,{state:'complete',text:'x'.repeat(4001)});});
    await f.process();expect((await f.job())).toMatchObject({state:'skipped',reason:'reply_unusable'});expect(f.control.sendMessage).not.toHaveBeenCalled();expect((await f.saved())?.messageCursor).toBe(f.item.cursor);
  });
  it.each([[429,'kindroid_demo_limit'],[402,'credit_exhausted'],[403,'kindroid_demo_invalid']] as const)('ends one text on a definite %i refusal',async(status,code)=>{
    const f=await demoInbox();await f.pendingReply();f.control.sendMessage.mockRejectedValue(new ChertError('forbidden',status,code));
    await f.process();expect((await f.job())).toMatchObject({state:'skipped',reason:code});expect((await f.job()).reply).toBeUndefined();
    expect((await f.saved())?.messageCursor).toBe(f.item.cursor);expect(f.control.sendMessage).toHaveBeenCalledOnce();expect(f.turns.streamMessage).not.toHaveBeenCalled();
  });
  it('keeps retrying a transient refusal with the same key',async()=>{
    const f=await demoInbox();await f.pendingReply();f.control.sendMessage.mockRejectedValueOnce(new ChertError('conflict',409,'kindroid_demo_call_active'));
    await expect(f.process()).rejects.toThrow();expect((await f.job()).state).toBe('sending');await f.process();
    expect(f.control.sendMessage.mock.calls.map(c=>c[3])).toEqual([(await f.job()).id,(await f.job()).id]);expect((await f.job()).state).toBe('sent');
  });
  it.each(['unknown','cancelled'] as const)('moves on from %s delivery, keeping the receipt id and never resending',async state=>{
    const f=await demoInbox();const outboundId=randomUUID();f.control.sendMessage.mockResolvedValue({id:outboundId,state});
    await f.process();await f.process();expect((await f.job())).toMatchObject({state:'skipped',reason:`delivery_${state}`,outboundId});
    expect(f.control.sendMessage).toHaveBeenCalledOnce();expect((await f.saved())?.messageCursor).toBe(f.item.cursor);
  });
  it('releases a demo text that an earlier release left held',async()=>{
    const f=await demoInbox();const id=await f.pendingReply();await f.store.mutate<MessageJob>('messages',id,row=>({...row,state:'delivery_uncertain'}));
    await f.process();expect((await f.job())).toMatchObject({state:'skipped',reason:'held_delivery_uncertain'});expect(f.control.sendMessage).not.toHaveBeenCalled();
  });
  it('still holds a private customer text for review',async()=>{
    const f=await fixture();f.turns.streamMessage.mockImplementation(async function*(_binding,id){f.outcomes.set(id,{state:'uncertain'});throw new Error('ambiguous_kin');});
    await f.process();expect((await f.job()).state).toBe('uncertain');expect((await f.saved())?.pendingMessageId).toBeTruthy();
  });
  it.each(['customer','demo'])('steps past an empty %s text without a Kin turn',async kind=>{
    const f=kind==='demo'?await demoFixture():await fixture();
    if(kind==='demo')(f as Awaited<ReturnType<typeof demoFixture>>).messages.mockResolvedValue({items:[{...(f as Awaited<ReturnType<typeof demoFixture>>).item,text:'  '}],next_cursor:f.item.cursor});
    else f.control.messages.mockResolvedValue({items:[{...f.item,text:''}],next_cursor:f.item.cursor});
    await f.process();expect((await f.job())).toMatchObject({state:'skipped',reason:'empty_message'});
    expect(f.turns.streamMessage).not.toHaveBeenCalled();expect(f.control.sendMessage).not.toHaveBeenCalled();expect((await f.saved())?.messageCursor).toBe(f.item.cursor);
  });
});
