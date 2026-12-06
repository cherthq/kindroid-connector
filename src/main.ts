import {serve} from '@hono/node-server';
import {readConfig} from './config.js';
import {PostgresStore} from './store.js';
import {createLogger} from './log.js';
import {createService} from './service.js';
const log=createLogger();
let stage='configuration';
let startupStore:PostgresStore|undefined;
let startupService:ReturnType<typeof createService>|undefined;
try{
 const config=readConfig();stage='database';const store=startupStore=await PostgresStore.connect(config.DATABASE_URL);stage='service';const service=startupService=createService(config,store,log);
 stage='prewarm';await service.start();stage='http';const server=serve({fetch:service.app.fetch,port:config.PORT,hostname:'0.0.0.0'});log.info('server_started');
 let stopping=false;const stop=async()=>{if(stopping)return;stopping=true;server.close();await service.stop();};
 for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{void stop().catch(()=>{log.error('shutdown_failed');process.exitCode=1;});});
 store.onLoss?.(()=>{void stop().finally(()=>{process.exitCode=1;});});
}catch(error){const safe=new Set(['schema_migration_required','schema_version_mismatch','connector_already_running']);log.error('startup_failed',{kind:stage,...(error instanceof Error&&safe.has(error.message)?{reason:error.message}:{})});try{if(startupService)await startupService.stop();else await startupStore?.close();}catch{log.error('startup_cleanup_failed');}process.exitCode=1;}
