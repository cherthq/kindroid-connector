import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { PostgresStore, type Store, type StoreTransaction } from './store.js';
import { Sealer } from './seal.js';
import { TurnService, type TurnRecord } from './kindroid/turns.js';
import type { MessageJob } from './messages.js';
import type { Binding } from './models.js';

const inputSchema=z.object({bindingId:z.string().uuid(),messageId:z.string().uuid(),action:z.enum(['skip','confirm-delivered']),
  historyReviewed:z.literal(true),deliveryReviewed:z.literal(true),outboundId:z.string().uuid().optional()}).strict();
export type MessageResolution=z.infer<typeof inputSchema>;
const requireState:(value:unknown,code:string)=>asserts value=(value,code)=>{if(!value)throw new Error(code);};
export function parseMessageReconcileArgs(args:string[]):MessageResolution {
  const values:Record<string,unknown>={};
  const names:Record<string,string>={'--binding':'bindingId','--message':'messageId','--action':'action','--outbound-id':'outboundId','--history-reviewed':'historyReviewed','--delivery-reviewed':'deliveryReviewed'};
  for(let i=0;i<args.length;i++){
    const flag=args[i]!,name=names[flag];requireState(name&&!Object.hasOwn(values,name),'usage');
    if(flag.endsWith('-reviewed'))values[name]=true;
    else{const value=args[++i];requireState(value&&!value.startsWith('--'),'usage');values[name]=value;}
  }
  return inputSchema.parse(values);
}

/** The CLI must hold the stopped connector's exclusive database lease. No network sends. */
export async function reconcileMessage(store:Store,seal:Sealer,value:MessageResolution,now=Date.now()):Promise<void>{
  const input=inputSchema.parse(value);
  const keys=[{collection:'bindings' as const,id:input.bindingId},{collection:'messages' as const,id:input.messageId},{collection:'turns' as const,id:input.messageId}];
  const inspect=(tx:StoreTransaction)=>{
    const binding=tx.get<Binding>('bindings',input.bindingId),job=tx.get<MessageJob>('messages',input.messageId),turn=tx.get<TurnRecord>('turns',input.messageId);
    requireState(binding&&job&&binding.pendingMessageId===job.id&&job.bindingId===binding.id&&job.generation===binding.pairingGeneration,'message_conflict');
    requireState(!binding.activeCallId,'call_in_progress');
    requireState(!['sent','skipped'].includes(job.state),'message_already_resolved');
    requireState(turn&&turn.bindingId===binding.id&&turn.purpose==='message'&&
      (turn.generation===job.generation||(turn.generation===undefined&&turn.transport==='direct-demo'&&binding.kind==='shared-demo')),'message_turn_missing');
    requireState(!['created','dispatching','running'].includes(turn.state),'message_turn_active');
    requireState(!binding.kindroidBlockedTurnId||binding.kindroidBlockedTurnId===turn.id,'another_turn_active');
    if(turn.state==='uncertain')requireState(turn.expiresAt<=now,'turn_not_reconcilable');
    if(input.outboundId&&job.outboundId)requireState(input.outboundId===job.outboundId,'outbound_receipt_conflict');
    if(input.action==='confirm-delivered')requireState(turn.state==='complete'&&job.reply&&(job.outboundId||input.outboundId),'delivery_receipt_required');
    return {binding,job,turn};
  };
  const current=await store.transaction(keys,inspect);
  if(current.turn.state==='uncertain'){
    const turns=new TurnService({store,seal,now:()=>now,fetch:async()=>{throw new Error('network_forbidden');}});
    try{await turns.reconcile(input.bindingId,input.messageId);}finally{await turns.close();}
  }
  await store.transaction(keys,tx=>{
    const {binding,job,turn}=inspect(tx);
    requireState(['complete','error','cancelled'].includes(turn.state),'message_turn_active');
    requireState(!binding.kindroidBlockedTurnId,'turn_requires_reconciliation');
    job.state=input.action==='skip'?'skipped':'sent';job.resolution={action:input.action,at:now};
    if(input.outboundId)job.outboundId=input.outboundId;
    job.text='';delete job.reply;delete turn.reply;tx.put('turns',turn);
    binding.messageCursor=job.cursor;delete binding.pendingMessageId;
    tx.put('messages',job);tx.put('bindings',binding);
  });
}

async function main(){
  let store:PostgresStore|undefined;
  try{
    const input=parseMessageReconcileArgs(process.argv.slice(2));
    const key=Buffer.from(process.env.SEAL_KEY??'','base64');requireState(process.env.DATABASE_URL&&key.length===32,'configuration_required');
    store=await PostgresStore.connect(process.env.DATABASE_URL);
    await reconcileMessage(store,new Sealer(new Map([[1,key]])),input);
    process.stdout.write('Message resolved after review. No message was sent.\n');
  }catch{
    process.stderr.write('Message reconciliation refused. Stop the connector and inspect the Kin chat and phone delivery first.\nUsage: npm run message:reconcile -- --binding UUID --message UUID --action skip|confirm-delivered --history-reviewed --delivery-reviewed [--outbound-id UUID]\n');
    process.exitCode=1;
  }finally{await store?.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await main();
