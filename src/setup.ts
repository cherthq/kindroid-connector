import { setupAvailable, setupAllowed, callsAllowed } from "./access.js";
import { randomUUID, randomBytes, generateKeyPairSync } from "node:crypto";
import {
  ChertControl,
  ChertError,
  type KindroidGrant,
  type LoginStart,
} from "./chert/control.js";
import type { WebView } from "./web/app.js";
import type { VoiceMode, OutboundPolicy } from "./models.js";
import { Sealer, fieldAad } from "./seal.js";
import { Serial, type Store } from "./store.js";
import type { Binding, Setup, CallRecord } from "./models.js";

export interface SetupHooks {
  changed(): Promise<void>;
  disconnect(bindingId: string): Promise<void>;
  callback(bindingId: string): Promise<{status: string}>;
}
export class SetupService {
  private readonly serial = new Serial();
  private readonly grants = new Serial();
  private readonly scopes = new Serial();
  constructor(
    readonly store: Store,
    readonly control: ChertControl,
    readonly seal: Sealer,
    private readonly hooks: SetupHooks,
    readonly callsEnabled: boolean,
    private readonly pilotProjects: Set<string>,
    readonly origin: string,
    readonly setupEnabled = false,
    readonly outboundEnabled = false,
    readonly voiceOptions: Array<{id:string;label:string;provider:string}> = [],
    readonly messagingAvailable = false,
  ) {}
  private pack(id: string, field: string, value: unknown) {
    return this.seal.seal(JSON.stringify(value), fieldAad(id, field));
  }
  private unpack<T>(id: string, field: string, value: string): T {
    return JSON.parse(this.seal.open(value, fieldAad(id, field))) as T;
  }
  private async session(id: string) {
    const s = await this.store.get<Setup>("setups", id);
    if (!s || s.expiresAt < Date.now()) throw new Error("session_expired");
    return s;
  }
  async bindingForSession(id: string) {
    const s = await this.session(id);
    const b = s.bindingId
      ? await this.store.get<Binding>("bindings", s.bindingId)
      : undefined;
    if (!b) throw new Error("signin_required");
    return b;
  }
  async token(id: string): Promise<string> {
    return this.grants.run(id, async () => {
      const b = await this.store.get<Binding>("bindings", id);
      if (!b || !b.grant) throw new Error("grant_missing");
      let grant = this.unpack<KindroidGrant>(id, "grant", b.grant);
      if (grant.expiresAt < Date.now() + 30000) {
        const previousRefresh = grant.refresh;
        const fresh = await this.control.refreshGrant(grant.refresh);
        if (
          fresh.projectId !== b.projectId ||
          fresh.lineId !== b.lineId ||
          this.seal.digest(fresh.phone, "owner") !== b.ownerDigest
        )
          throw new Error("grant_scope_changed");
        grant = fresh;
        await this.store.mutate<Binding>("bindings", id, (current) => {
          if (current.status === "disconnected")
            throw new Error("grant_revoked");
          if (this.unpack<KindroidGrant>(id, "grant", current.grant).refresh !== previousRefresh)
            throw new Error("connection_changed");
          current.grant = this.pack(id, "grant", grant);
          return current;
        });
      }
      return grant.access;
    });
  }
  async cleanupCall(bindingId: string, callId: string) {
    const b = await this.store.get<Binding>("bindings", bindingId);
    if (!b?.grant) throw new Error("cleanup_grant_missing");
    const g = this.unpack<KindroidGrant>(b.id, "grant", b.grant);
    return this.control.cleanupCall(g.refresh, b.projectId, b.lineId, callId);
  }
  async startLogin(id: string) {
    if(!setupAvailable(this.setupEnabled,this.pilotProjects))throw new Error("pilot_paused");
    await this.serial.run(id, async () => {
      const current = await this.store.get<Setup>("setups", id);
      if (
        current?.login &&
        current.expiresAt > Date.now() &&
        current.loginStartedAt! > Date.now() - 10000
      )
        return;
      const login = await this.control.startLogin();
      const s: Setup = {
        id,
        createdAt: Date.now(),
        expiresAt: Date.now() + 86400000,
        login: this.pack(id, "login", login),
        loginStartedAt: Date.now(),
      };
      await this.store.put("setups", s);
    });
  }
  async pollLogin(id: string) {
    await this.serial.run(id, async () => {
      const s = await this.session(id);
      if (!s.login) return;
      const login = this.unpack<LoginStart>(id, "login", s.login);
      if ((s.loginStartedAt ?? 0) + login.expiresIn * 1000 < Date.now())
        throw new Error("login_expired");
      if (s.lastPollAt && Date.now() - s.lastPollAt < login.interval * 1000)
        return;
      s.lastPollAt = Date.now();
      await this.store.put("setups", s);
      const result = await this.control.pollLogin(login.deviceCode);
      if (result.status === "pending") return;
      if (result.status === "expired") throw new Error("login_expired");
      const g = result.grant;
      if (!setupAllowed(this.setupEnabled,this.pilotProjects,g.projectId)) {
        await this.control.revokeGrant(g.refresh);
        throw new Error("pilot_invite_required");
      }
      await this.scopes
        .run(`${g.projectId}:${g.lineId}`, async () => {
          const bindings = await this.store.list<Binding>("bindings");
          let binding = bindings.find(
            (b) =>
              b.projectId === g.projectId &&
              b.lineId === g.lineId &&
              b.status !== "disconnected",
          );
          if (
            binding &&
            binding.ownerDigest !== this.seal.digest(g.phone, "owner")
          )
            throw new Error("line_occupied");
          if (binding?.status === "disconnecting")
            throw new Error("cleanup_pending");
          const lines = await this.control.lines(g.access, g.projectId);
          const line = lines.find((l) => l.id === g.lineId);
          if (!line?.phone_number) throw new Error("line_unavailable");
          let resumedStatus: Binding['status'] | undefined;
          let resumedPolicy: OutboundPolicy | undefined;
          const pairingGeneration = binding?.pairingGeneration;
          if (binding?.scope && binding.connection) {
            await this.assertIdle(binding);
            resumedStatus = binding.status;
            // Block new calls while ownership moves between grants. Consent belongs to
            // the new grant and is deliberately off until the owner enables it again.
            await this.store.mutate<Binding>('bindings', binding.id, current => {
              if (['disconnecting', 'disconnected'].includes(current.status) || current.pairingGeneration !== pairingGeneration)
                throw new Error('cleanup_pending');
              return { ...current, status: 'paused', outbound: current.outbound ? { ...current.outbound, enabled: false } : undefined };
            });
            await this.control.adoptGrant(
              g.access,
              binding.scope.binding_id,
              this.seal.open(
                binding.connection,
                fieldAad(binding.id, "connection"),
              ),
            );
            if (binding.pairing?.appInstanceId && binding.pairing.webhook) {
              await this.control.registerPairing(g.access, binding.scope.binding_id, binding.pairingGeneration);
              resumedPolicy = await this.control.setPolicy(g.access, {
                enabled: false,
                timezone: binding.outbound?.timezone ?? 'UTC',
                quietStart: binding.outbound?.quietStart ?? '22:00',
                quietEnd: binding.outbound?.quietEnd ?? '08:00',
              });
              if (resumedPolicy.enabled) throw new Error('invalid_callback_policy');
            }
          }
          if (!binding) {
            const bid = randomUUID();
            binding = {
              id: bid,
              projectId: g.projectId,
              projectName: result.projectName ?? "Chert project",
              lineId: g.lineId,
              grant: "",
              phone: this.seal.seal(g.phone, fieldAad(bid, "phone")),
              line: this.seal.seal(line.phone_number, fieldAad(bid, "line")),
              ownerDigest: this.seal.digest(g.phone, "owner"),
              voice: "connector",
              pairingGeneration: 0,
              status: "setup",
              updatedAt: Date.now(),
            };
          }
          const existing = await this.store.get<Binding>(
            "bindings",
            binding.id,
          );
          if (existing) {
            const bid = binding.id;
            binding = await this.store.mutate<Binding>(
              "bindings",
              bid,
              (current) => {
                if (
                  current.status === "disconnecting" ||
                  current.status === "disconnected" ||
                  current.pairingGeneration !== pairingGeneration
                )
                  throw new Error("cleanup_pending");
                return {
                  ...current,
                  grant: this.pack(bid, "grant", g),
                  ...(resumedStatus ? { status: resumedStatus, outbound: resumedPolicy } : {}),
                  updatedAt: Date.now(),
                };
              },
            );
          } else {
            binding.grant = this.pack(binding.id, "grant", g);
            await this.store.put("bindings", binding);
          }
          s.bindingId = binding.id;
          delete s.login;
          await this.store.put("setups", s);
          if (resumedStatus) await this.hooks.changed();
        })
        .catch(async (error) => {
          try {
            await this.control.revokeGrant(g.refresh);
          } catch {}
          throw error;
        });
    });
  }
  private async assertIdle(b: Binding) {
    if (['disconnecting','disconnected'].includes(b.status)) throw new Error('connection_disabled');
    if ((await this.store.openCalls<CallRecord>()).some(c=>c.bindingId===b.id)) throw new Error('call_in_progress');
  }
  async selectKin(session: string, kinId: string, name: string, voice: VoiceMode) {
    return this.serial.run(session, async()=>{
      const b=await this.bindingForSession(session); await this.assertIdle(b);
      if(!/^[A-Za-z0-9_-]{1,128}$/.test(kinId)||!name.trim()||name.length>80||!['native','connector'].includes(voice))throw new Error('invalid_kin');
      if(b.pairing?.appInstanceId)throw new Error('disconnect_before_repair');
      const {privateKey,publicKey}=generateKeyPairSync('ed25519');const token=randomBytes(32).toString('base64url');
      await this.store.mutate<Binding>('bindings',b.id,current=>{
        if(['disconnecting','disconnected'].includes(current.status))throw new Error('connection_disabled');
        if(current.pairing?.appInstanceId)throw new Error('disconnect_before_repair');
        if(current.pairingGeneration!==b.pairingGeneration)throw new Error('pairing_changed');
        return {...current,kinId,kinName:name.trim(),voice,messagingEnabled:true,pairingGeneration:current.pairingGeneration+1,
          pairing:{appToken:this.seal.seal(token,fieldAad(b.id,'appToken')),tokenDigest:this.seal.digest(token,'app-token'),
            privateKey:this.seal.seal(privateKey.export({format:'pem',type:'pkcs8'}).toString(),fieldAad(b.id,'privateKey')),
            publicKey:publicKey.export({format:'pem',type:'spki'}).toString(),expiresAt:Date.now()+30*60_000},updatedAt:Date.now()};
      });
    });
  }
  async activate(session:string) {
    return this.serial.run(session,async()=>{
      const chosen=await this.bindingForSession(session);
      await this.scopes.run(`${chosen.projectId}:${chosen.lineId}`,async()=>{
        const b=await this.bindingForSession(session);await this.assertIdle(b);
        if(!callsAllowed(this.callsEnabled,this.pilotProjects,b.projectId))throw new Error('calls_paused');
        if(!b.kinId||!b.pairing?.appInstanceId||!b.pairing.webhook)throw new Error('pairing_required');
        const token=await this.token(b.id);const lines=await this.control.lines(token,b.projectId);const line=lines.find(l=>l.id===b.lineId);
        if(!line||!line.supports_audio||line.current_call_id)throw new Error('line_busy');
        const allowance=await this.control.allowance(token,b.projectId);if(!allowance)throw new Error('allowance_unknown');
        const minutesLeft=allowance.minutes_left??allowance.trial_minutes_left??undefined;
        if(allowance.shared!==false&&(typeof minutesLeft!=='number'||minutesLeft<=0))throw new Error('allowance_exhausted');
        const connectors=await this.control.connectors(token,b.projectId);
        if(connectors.some(c=>c.scope.line_id===b.lineId&&['active','draining'].includes(c.state)&&c.scope.binding_id!==b.scope?.binding_id))throw new Error('line_occupied');
        if(!b.scope){const enrolled=await this.control.enroll(token,b.projectId,b.lineId,'kindroid-connector');b.scope=enrolled.scope;
          b.connection=this.seal.seal(enrolled.credentials.connection,fieldAad(b.id,'connection'));b.recovery=this.seal.seal(enrolled.credentials.recovery,fieldAad(b.id,'recovery'));
          await this.store.mutate<Binding>('bindings',b.id,current=>{if(['disconnecting','disconnected'].includes(current.status))throw new Error('connection_disabled');return {...current,scope:b.scope,connection:b.connection,recovery:b.recovery};});
        }
        if(!connectors.some(c=>c.scope.binding_id===b.scope!.binding_id&&c.state==='active'))await this.control.activate(token,b.projectId,b.scope.binding_id,null,line.assignment_generation);
        await this.control.registerPairing(token,b.scope.binding_id,b.pairingGeneration);
        await this.store.mutate<Binding>('bindings',b.id,current=>{if(['disconnecting','disconnected'].includes(current.status))throw new Error('connection_disabled');return {...current,status:'ready',minutesLeft,reason:undefined,updatedAt:Date.now()};});
        await this.hooks.changed();
      });
    });
  }
  async setVoice(session:string,voice:VoiceMode,voiceChoice?:string){if(voiceChoice!==undefined&&!this.voiceOptions.some(v=>v.id===voiceChoice))throw new Error('invalid_voice');const b=await this.bindingForSession(session);await this.assertIdle(b);if(!['connector','native'].includes(voice))throw new Error('invalid_voice');await this.store.mutate<Binding>('bindings',b.id,c=>{if(['disconnecting','disconnected'].includes(c.status)||c.pairingGeneration!==b.pairingGeneration)throw new Error('connection_disabled');return {...c,voice,...(voiceChoice!==undefined?{voiceChoice}:{})};});}
  async setPolicy(session:string,policy:Pick<OutboundPolicy,'enabled'|'timezone'|'quietStart'|'quietEnd'>){
    const b=await this.bindingForSession(session);if(b.status!=='ready')throw new Error('pairing_required');
    if(policy.enabled&&(!this.outboundEnabled||!callsAllowed(this.callsEnabled,this.pilotProjects,b.projectId)))throw new Error('calls_paused');
    const token=await this.token(b.id);const saved=await this.control.setPolicy(token,policy);
    await this.store.mutate<Binding>('bindings',b.id,c=>{if(c.status!=='ready'||c.pairingGeneration!==b.pairingGeneration)throw new Error('connection_disabled');if(this.unpack<KindroidGrant>(b.id,'grant',c.grant).access!==token)throw new Error('connection_changed');if(c.outbound&&c.outbound.version>saved.version)return c;return {...c,outbound:saved};});
  }
  async requestCallback(session:string){const b=await this.bindingForSession(session);if(!this.outboundEnabled||!callsAllowed(this.callsEnabled,this.pilotProjects,b.projectId))throw new Error('calls_paused');if(b.status!=='ready')throw new Error('pairing_required');return this.hooks.callback(b.id);}
  async disconnect(session:string){
    const b=await this.bindingForSession(session);
    await this.store.mutate<Binding>('bindings',b.id,c=>c.status==='disconnected'?c:{...c,status:'disconnecting',outbound:c.outbound?{...c.outbound,enabled:false}:undefined,pairingGeneration:c.pairingGeneration+1});
    await this.scopes.run(`${b.projectId}:${b.lineId}`,async()=>{await this.hooks.disconnect(b.id);});
  }
  async finishDisconnect(id:string){
    const b=await this.store.get<Binding>('bindings',id);if(!b||b.status!=='disconnecting')return;
    if((await this.store.openCalls<CallRecord>()).some(c=>c.bindingId===id))return;
    const grant=this.unpack<KindroidGrant>(id,'grant',b.grant);await this.control.revokeGrant(grant.refresh);
    await this.store.mutate<Binding>('bindings',id,c=>{c.status='disconnected';c.grant='';c.phone='';c.line='';delete c.pairing;delete c.connection;delete c.recovery;delete c.scope;return c;});
  }
  async status(id?:string):Promise<WebView>{
    const start:WebView={step:'start',setupAvailable:setupAvailable(this.setupEnabled,this.pilotProjects),notice:setupAvailable(this.setupEnabled,this.pilotProjects)?undefined:'pilot_paused'};
    if(!id)return start;const s=await this.store.get<Setup>('setups',id);if(!s||s.expiresAt<Date.now())return start;
    if(s.login){const l=this.unpack<LoginStart>(id,'login',s.login);return {step:'signin',login:{url:l.verificationUrlComplete,code:l.userCode,expiresAt:(s.loginStartedAt??0)+l.expiresIn*1000}};}
    if(!s.bindingId)return start;const b=await this.store.get<Binding>('bindings',s.bindingId);if(!b)return start;
    if(b.status==='disconnected')return {step:'disconnected'};
    const busy=(await this.store.openCalls<CallRecord>()).some(c=>c.bindingId===b.id);
    const messageJob=b.pendingMessageId?await this.store.get('messages',b.pendingMessageId):undefined;
    const messagePaused=messageJob?.state==='failed'||messageJob?.state==='uncertain'||messageJob?.state==='delivery_uncertain';
    const common={projectName:b.projectName,line:this.seal.open(b.line,fieldAad(b.id,'line')),ownerLast4:this.seal.open(b.phone,fieldAad(b.id,'phone')).slice(-4),
      minutesLeft:b.minutesLeft,kin:b.kinId?{id:b.kinId,name:b.kinName??'Your Kin'}:undefined,voice:b.voice,voiceChoice:b.voiceChoice,voiceOptions:this.voiceOptions,
      messagingEnabled:this.messagingAvailable&&b.messagingEnabled!==false&&!!b.pairing?.appInstanceId&&!['disconnecting','disconnected','paused'].includes(b.status),
      activationAvailable:callsAllowed(this.callsEnabled,this.pilotProjects,b.projectId)&&!busy&&!b.kindroidBlockedTurnId,
      callsEnabled:callsAllowed(this.callsEnabled,this.pilotProjects,b.projectId)&&b.status==='ready'&&!busy&&!b.kindroidBlockedTurnId,
      outboundAvailable:this.outboundEnabled&&callsAllowed(this.callsEnabled,this.pilotProjects,b.projectId)&&b.status==='ready'&&!busy&&!b.kindroidBlockedTurnId,outbound:b.outbound,
      nativeEnabled:true,nativePreviewAvailable:false,notice:busy?'call_in_progress':b.kindroidBlockedTurnId?'reconciliation_required':messagePaused?'message_paused':!callsAllowed(this.callsEnabled,this.pilotProjects,b.projectId)?'calls_paused':b.reason};
    if(b.status==='disconnecting')return {step:'disconnecting',...common};
    if(b.status==='ready')return {step:'ready',...common};
    if(b.pairing)return {step:'pair',...common,appToken:b.pairing.appInstanceId?undefined:this.seal.open(b.pairing.appToken,fieldAad(b.id,'appToken')),bundleDownloadUrl:'/setup/bundle',expiresAt:b.pairing.expiresAt,paired:!!b.pairing.appInstanceId};
    return {step:'kin',...common};
  }
}
