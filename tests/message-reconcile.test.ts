import {describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {reconcileMessage,parseMessageReconcileArgs,type MessageResolution} from '../src/message-reconcile.js';
import {MemoryStore} from '../src/store.js';
import {Sealer,fieldAad} from '../src/seal.js';
import type {Binding} from '../src/models.js';
import type {MessageJob} from '../src/messages.js';

async function fixture(){
  const store=new MemoryStore(),seal=new Sealer(new Map([[1,Buffer.alloc(32,27)]]));
  const bindingId=randomUUID(),messageId=randomUUID(),outboundId=randomUUID(),now=100_000;
  await store.put('bindings',{id:bindingId,pairingGeneration:2,status:'setup',pendingMessageId:messageId});
  await store.put<MessageJob>('messages',{id:messageId,bindingId,generation:2,inboundId:randomUUID(),outboundId,cursor:'9007199254740993',text:seal.seal('Private input',fieldAad(messageId,'text')),reply:seal.seal('Private reply',fieldAad(messageId,'reply')),state:'delivery_uncertain',createdAt:1});
  await store.put('turns',{id:messageId,bindingId,purpose:'message',generation:2,state:'complete',reply:seal.seal('Private reply',fieldAad(messageId,'reply')),expiresAt:now-1});
  const input:MessageResolution={bindingId,messageId,action:'skip',historyReviewed:true,deliveryReviewed:true};
  const run=(overrides:Partial<MessageResolution>={})=>reconcileMessage(store,seal,{...input,...overrides},now);
  return {store,seal,bindingId,messageId,outboundId,now,input,run};
}
describe('reviewed message reconciliation',()=>{
  it('resolves a matching sponsored direct-demo job without inventing an app pairing generation',async()=>{
    const f=await fixture();await f.store.mutate('bindings',f.bindingId,row=>({...row,kind:'shared-demo'}));
    await f.store.mutate('turns',f.messageId,row=>{delete row.generation;return {...row,transport:'direct-demo'};});
    await f.run({action:'confirm-delivered'});expect((await f.store.get('messages',f.messageId))?.state).toBe('sent');
    expect((await f.store.get('turns',f.messageId))?.reply).toBeUndefined();
  });
  it('does not use direct-demo compatibility to bypass a customer turn generation mismatch',async()=>{
    const f=await fixture();await f.store.mutate('turns',f.messageId,row=>{delete row.generation;return {...row,transport:'direct-demo'};});
    await expect(f.run()).rejects.toThrow('message_turn_missing');
  });
  it.each(['skip','confirm-delivered'] as const)('atomically resolves %s, retains receipt identity, and clears private content',async action=>{
    const f=await fixture();await f.run({action});
    expect(await f.store.get('messages',f.messageId)).toMatchObject({state:action==='skip'?'skipped':'sent',outboundId:f.outboundId,text:'',resolution:{action,at:f.now}});
    expect((await f.store.get('messages',f.messageId))?.reply).toBeUndefined();
    expect((await f.store.get('turns',f.messageId))?.reply).toBeUndefined();
    expect(await f.store.get('bindings',f.bindingId)).toMatchObject({messageCursor:'9007199254740993'});
    expect((await f.store.get('bindings',f.bindingId))?.pendingMessageId).toBeUndefined();
    await expect(f.run({action})).rejects.toThrow('message_conflict');
  });
  it('requires both review acknowledgements before changing data',async()=>{
    const f=await fixture();const before=await f.store.list('messages');
    await expect(f.run({historyReviewed:false as true})).rejects.toThrow();
    await expect(f.run({deliveryReviewed:false as true})).rejects.toThrow();
    expect(await f.store.list('messages')).toEqual(before);
  });
  it('requires a known outbound receipt to confirm delivery and accepts an explicitly supplied receipt',async()=>{
    const f=await fixture();await f.store.mutate('messages',f.messageId,row=>{delete row.outboundId;return row;});
    await expect(f.run({action:'confirm-delivered'})).rejects.toThrow('delivery_receipt_required');
    await f.run({action:'confirm-delivered',outboundId:f.outboundId});
    expect(await f.store.get('messages',f.messageId)).toMatchObject({state:'sent',outboundId:f.outboundId});
  });
  it('rejects conflicting receipts and a confirmation without a completed reply',async()=>{
    const f=await fixture();await expect(f.run({action:'confirm-delivered',outboundId:randomUUID()})).rejects.toThrow('outbound_receipt_conflict');
    await f.store.mutate('turns',f.messageId,row=>({...row,state:'error'}));
    await expect(f.run({action:'confirm-delivered'})).rejects.toThrow('delivery_receipt_required');
    expect((await f.store.get('bindings',f.bindingId))?.pendingMessageId).toBe(f.messageId);
  });
  it.each(['created','dispatching','running'])('refuses an active %s turn even after its expiry',async state=>{
    const f=await fixture();await f.store.mutate('turns',f.messageId,row=>({...row,state}));
    await expect(f.run()).rejects.toThrow('message_turn_active');
    expect((await f.store.get('messages',f.messageId))?.state).toBe('delivery_uncertain');
  });
  it('reconciles an expired uncertain Kin turn before explicitly skipping the message',async()=>{
    const f=await fixture();await f.store.mutate('turns',f.messageId,row=>({...row,state:'uncertain'}));
    await f.store.mutate('bindings',f.bindingId,row=>({...row,kindroidBlockedTurnId:f.messageId}));
    await f.run();expect((await f.store.get('turns',f.messageId))?.state).toBe('cancelled');
    expect((await f.store.get('messages',f.messageId))?.state).toBe('skipped');expect((await f.store.get('bindings',f.bindingId))?.kindroidBlockedTurnId).toBeUndefined();
  });
  it('does not clear an unexpired uncertain Kin turn',async()=>{
    const f=await fixture();await f.store.mutate('turns',f.messageId,row=>({...row,state:'uncertain',expiresAt:f.now+1}));
    await expect(f.run()).rejects.toThrow('turn_not_reconcilable');expect((await f.store.get('turns',f.messageId))?.state).toBe('uncertain');
  });
  it.each(['binding','generation','pending','active-call','other-turn','missing-turn'])('refuses changed or invalid %s ownership',async reason=>{
    const f=await fixture();
    if(reason==='binding')await f.store.mutate('messages',f.messageId,row=>({...row,bindingId:randomUUID()}));
    if(reason==='generation')await f.store.mutate('bindings',f.bindingId,row=>({...row,pairingGeneration:3}));
    if(reason==='pending')await f.store.mutate('bindings',f.bindingId,row=>({...row,pendingMessageId:randomUUID()}));
    if(reason==='active-call')await f.store.mutate('bindings',f.bindingId,row=>({...row,activeCallId:randomUUID()}));
    if(reason==='other-turn')await f.store.mutate('bindings',f.bindingId,row=>({...row,kindroidBlockedTurnId:randomUUID()}));
    if(reason==='missing-turn')await f.store.delete('turns',f.messageId);
    await expect(f.run()).rejects.toThrow();expect((await f.store.get('messages',f.messageId))?.state).toBe('delivery_uncertain');
  });
  it('rechecks ownership in the final atomic resolution transaction',async()=>{
    const f=await fixture();const original=f.store.transaction.bind(f.store);let transactions=0;
    vi.spyOn(f.store,'transaction').mockImplementation(async(keys,fn)=>{
      if(++transactions===2)await f.store.mutate<Binding>('bindings',f.bindingId,row=>({...row,pairingGeneration:3}));
      return original(keys,fn);
    });
    await expect(f.run()).rejects.toThrow('message_conflict');expect((await f.store.get('messages',f.messageId))?.state).toBe('delivery_uncertain');
  });
});
describe('message reconciliation command arguments',()=>{
  const args=()=>['--binding',randomUUID(),'--message',randomUUID(),'--action','skip','--history-reviewed','--delivery-reviewed'];
  it('accepts explicit review flags and only supported actions',()=>{expect(parseMessageReconcileArgs(args())).toMatchObject({action:'skip',historyReviewed:true,deliveryReviewed:true});});
  it.each(['missing-review','duplicate','unknown','invalid-id'])('rejects %s arguments',reason=>{
    const input=args();if(reason==='missing-review')input.pop();if(reason==='duplicate')input.push('--history-reviewed');if(reason==='unknown')input.push('--force');if(reason==='invalid-id')input[1]='not-a-uuid';
    expect(()=>parseMessageReconcileArgs(input)).toThrow();
  });
});
