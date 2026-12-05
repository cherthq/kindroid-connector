import {PostgresStore} from './store.js';
import {Sealer} from './seal.js';
import {TurnService,KindroidTurnError} from './kindroid/turns.js';
let store:PostgresStore|undefined;
try{
 const args=process.argv.slice(2);
 const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
 if(args.length!==5||args[0]!=='--binding'||!uuid.test(args[1]!)||args[2]!=='--turn'||!uuid.test(args[3]!)||args[4]!=='--history-reviewed')throw new Error('usage');
 const key=Buffer.from(process.env.SEAL_KEY??'','base64');if(!process.env.DATABASE_URL||key.length!==32)throw new Error('configuration_required');
 store=await PostgresStore.connect(process.env.DATABASE_URL);
 const turns=new TurnService({store,seal:new Sealer(new Map([[1,key]]))});
 await turns.reconcile(args[1]!,args[3]!);await turns.close();
 process.stdout.write('Expired uncertain turn reconciled. No message was resent.\n');
}catch(error){
 const known=new Set(['configuration_required','connector_already_running','schema_migration_required']);
 const code=error instanceof KindroidTurnError?error.code:error instanceof Error&&known.has(error.message)?error.message:'reconciliation_refused';
 process.stderr.write(code+'\nUsage: npm run turn:reconcile -- --binding UUID --turn UUID --history-reviewed\nStop the connector and inspect the actual Kin chat history before acknowledging review.\n');process.exitCode=1;
}finally{await store?.close();}
