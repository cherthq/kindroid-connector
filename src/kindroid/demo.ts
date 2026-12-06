import { Hono, type Context } from 'hono';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../store.js';
import type { Binding } from '../models.js';
import { KindroidTurnError, type TurnRecord, type TurnService } from './turns.js';

export interface DemoOptions {
  enabled: boolean;
  bindingId?: string;
  publicOrigin: string;
  store: Store;
  turns: Pick<TurnService, 'streamMessage' | 'messageResult'> & {isReady?:(bindingId:string)=>Promise<boolean>};
  /**
   * Peer identity for per-visitor limits. Railway's edge overwrites X-Real-IP on public traffic,
   * so it is server-derived there; the global minute and day caps stay as the backstop.
   */
  clientKey?: (context: Context) => string;
  now?: () => number;
}
const UNKNOWN_PEER = createHash('sha256').update('unknown-peer').digest('hex');
const input = z.object({ requestId: z.string().uuid(), message: z.string().trim().min(1).max(1000) }).strict();
const publicErrors = new Set(['rate_limited','subscription','authentication','message_already_processed','message_requires_reconciliation','turn_requires_reconciliation','message_conflict']);
const safeError = (error: unknown) => error instanceof KindroidTurnError && publicErrors.has(error.code) ? error.code : 'demo_unavailable';

/** One deliberately shared Kin conversation, with no public history or private identifiers. */
export class KindroidDemo {
  private active = false;
  private readonly clients = new Map<string, number[]>();
  /** Per-visitor daily use, so one visitor cannot spend the shared 60-a-day budget alone. */
  private readonly daily = new Map<string, number[]>();
  private readonly now: () => number;
  constructor(private readonly options: DemoOptions) {
    this.now = options.now ?? Date.now;
    if (new URL(options.publicOrigin).origin !== options.publicOrigin) throw new Error('invalid_demo_origin');
  }
  private async available() {
    if (!this.options.enabled || !this.options.bindingId) return false;
    if(this.options.turns.isReady)return this.options.turns.isReady(this.options.bindingId);
    const b = await this.options.store.get<Binding>('bindings', this.options.bindingId);
    return !!b && ['setup','ready'].includes(b.status) && !!b.kinId && !!b.pairing?.appInstanceId && !!b.pairing.webhook && !b.kindroidBlockedTurnId;
  }
  routes() {
    const app = new Hono();
    app.use('/api/demo/*', async (c,next)=>{c.header('Cache-Control','no-store');await next();});
    app.get('/api/demo/status',async c=>c.json({available:!this.active && await this.available(),sharedConversation:true}));
    app.post('/api/demo/chat',async c=>{
      if(c.req.header('origin')!==this.options.publicOrigin)return c.json({error:'origin_not_allowed'},403);
      if(!/^application\/json(?:;|$)/i.test(c.req.header('content-type')??'')||c.req.header('content-encoding'))return c.json({error:'json_required'},415);
      if(Number(c.req.header('content-length')??0)>4096)return c.json({error:'message_too_large'},413);
      let parsed:z.infer<typeof input>;
      try {
        const chunks:Uint8Array[]=[];let size=0;
        if(c.req.raw.body)for await(const chunk of c.req.raw.body){size+=chunk.byteLength;if(size>4096)return c.json({error:'message_too_large'},413);chunks.push(chunk);}
        parsed=input.parse(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))));
      }catch{return c.json({error:'invalid_message'},400);}
      if(this.active)return c.json({error:'demo_busy'},429);
      this.active=true;
      try {
        if(!await this.available()){this.active=false;return c.json({error:'demo_unavailable'},503);}
        const now=this.now();
        // The durable journal keeps provider spend limits across process restarts.
        const recent=(await this.options.store.list<TurnRecord>('turns')).filter(t=>t.bindingId===this.options.bindingId&&t.purpose==='message'&&t.createdAt>now-86400_000);
        if(recent.length>=60||recent.filter(t=>t.createdAt>now-60_000).length>=6){this.active=false;return c.json({error:'rate_limited'},429);}
        const key=createHash('sha256').update(this.options.clientKey?.(c)||'unknown-peer').digest('hex');
        for(const [stored,times] of this.clients)if(!times.some(t=>t>now-60_000))this.clients.delete(stored);
        const times=(this.clients.get(key)??[]).filter(t=>t>now-60_000);
        if(times.length>=3||(!this.clients.has(key)&&this.clients.size>=2000)){this.active=false;return c.json({error:'rate_limited'},429);}
        for(const [stored,days] of this.daily)if(!days.some(t=>t>now-86400_000))this.daily.delete(stored);
        const days=(this.daily.get(key)??[]).filter(t=>t>now-86400_000);
        if(key!==UNKNOWN_PEER&&(days.length>=20||(!this.daily.has(key)&&this.daily.size>=5000))){this.active=false;return c.json({error:'rate_limited'},429);}
        this.clients.set(key,[...times,now]);if(key!==UNKNOWN_PEER)this.daily.set(key,[...days,now]);
      }catch{this.active=false;return c.json({error:'demo_unavailable'},503);}
      const abort=new AbortController();
      const onAbort=()=>abort.abort();c.req.raw.signal.addEventListener('abort',onAbort,{once:true});
      if(c.req.raw.signal.aborted)abort.abort();
      const encoder=new TextEncoder();
      const body=new ReadableStream<Uint8Array>({
        start:controller=>{
          const emit=(event:string,data:unknown)=>{if(!abort.signal.aborted)controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify({type:event,...(data as Record<string,unknown>)})}\n\n`));};
          void (async()=>{
            try {
              emit('disclosure',{sharedConversation:true,message:'This demo uses one shared conversation with Gary’s test Kin. Gary and later visitors may see or recall what you send. Do not send private information.'});
              for await(const output of this.options.turns.streamMessage(this.options.bindingId!,parsed.requestId,parsed.message,abort.signal)){
                if(output.type==='phrase')emit('phrase',{text:output.text});
              }
              const result=await this.options.turns.messageResult(this.options.bindingId!,parsed.requestId);
              if(result?.state==='complete')emit('complete',{});else if(!abort.signal.aborted)emit('error',{error:'demo_unavailable'});
            }catch(error){emit('error',{error:safeError(error)});}
            finally{this.active=false;c.req.raw.signal.removeEventListener('abort',onAbort);if(!abort.signal.aborted)controller.close();}
          })();
        },
        cancel:()=>abort.abort(),
      });
      return new Response(body,{headers:{'content-type':'text/event-stream','cache-control':'no-store','x-accel-buffering':'no','x-content-type-options':'nosniff'}});
    });
    app.onError((_error,c)=>c.json({error:'demo_unavailable'},503));
    return app;
  }
}
