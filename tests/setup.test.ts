import { describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { MemoryStore } from '../src/store.js';
import { Sealer, fieldAad } from '../src/seal.js';
import { TurnService } from '../src/kindroid/turns.js';
import { SetupService } from '../src/setup.js';
import type { ChertControl, KindroidGrant } from '../src/chert/control.js';
import type { Binding, Setup, OutboundPolicy } from '../src/models.js';

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
async function until(check: () => boolean | Promise<boolean>) { for (let i = 0; i < 100; i += 1) { if (await check()) return; await new Promise((resolve) => setImmediate(resolve)); } throw new Error('condition_not_reached'); }

async function fixture(options: { setupEnabled?: boolean; callsEnabled?: boolean; pilot?: boolean; outboundEnabled?: boolean; voiceOptions?:Array<{id:string;label:string;provider:string}> } = {}) {
  const store = new MemoryStore(); const seal = new Sealer(new Map([[1, Buffer.alloc(32, 13)]]));
  const id = randomUUID(); const sessionId = randomUUID(); const projectId = randomUUID(); const lineId = randomUUID();
  const grant: KindroidGrant = { access: 'private-access', refresh: 'private-refresh', expiresAt: Date.now() + 3_600_000, projectId, lineId, phone: '+15555550101' };
  const scope = { project_id: projectId, line_id: lineId, binding_id: randomUUID(), binding_epoch: 1, instance_id: randomUUID(), connection_generation: 1, session_mode: 'byor' as const };
  const binding: Binding = { id, projectId, lineId, projectName: 'Test project', grant: seal.seal(JSON.stringify(grant), fieldAad(id, 'grant')),
    phone: seal.seal(grant.phone, fieldAad(id, 'phone')), line: seal.seal('+15555550999', fieldAad(id, 'line')), ownerDigest: seal.digest(grant.phone, 'owner'),
    status: 'setup', voice: 'connector', kinId: 'selected-kin', kinName: 'Test Kin', pairingGeneration: 1, updatedAt: Date.now(),
    pairing: { appToken: seal.seal('private-app-token', fieldAad(id, 'appToken')), tokenDigest: seal.digest('private-app-token', 'app-token'),
      privateKey: 'sealed-private-key', publicKey: 'public-key', expiresAt: Date.now() + 60_000, appInstanceId: randomUUID(), webhook: 'sealed-webhook' } };
  await store.put('bindings', binding);
  await store.put<Setup>('setups', { id: sessionId, bindingId: id, createdAt: Date.now(), expiresAt: Date.now() + 3_600_000 });
  let active = false;
  const control = {
    startLogin: vi.fn(async () => ({ deviceCode: 'private-device-code', userCode: 'TEST-CODE', verificationUrlComplete: 'https://chert.example/verify', expiresIn: 600, interval: 5 })),
    pollLogin: vi.fn(async () => ({ status: 'approved' as const, grant, projectName: 'Test project' })),
    refreshGrant: vi.fn(async (_refresh: string) => grant), revokeGrant: vi.fn(async (_refresh: string) => {}),
    lines: vi.fn(async () => [{ id: lineId, phone_number: '+15555550999', status: 'available', supports_audio: true, current_call_id: null, assignment_generation: 1 }]),
    allowance: vi.fn(async () => ({ shared: true, minutes_left: 5 })),
    connectors: vi.fn(async (): Promise<Array<{ scope: typeof scope; state: string }>> => active ? [{ scope, state: 'active' }] : []),
    enroll: vi.fn(async () => ({ scope, credentials: { connection: 'private-connection', recovery: 'private-recovery' } })),
    activate: vi.fn(async () => { active = true; }), revoke: vi.fn(async () => {}),
    registerPairing: vi.fn(async () => {}), adoptGrant: vi.fn(async () => {}),
    setPolicy: vi.fn(async (_token: string, policy: Pick<OutboundPolicy, 'enabled' | 'timezone' | 'quietStart' | 'quietEnd'>): Promise<OutboundPolicy> => ({ ...policy, dailyCap: 3, cooldownSeconds: 3600, version: 1 })),
  };
  const hooks = { changed: vi.fn(async () => {}), disconnect: vi.fn(async (_id: string) => {}), callback: vi.fn(async (_id: string) => ({ status: 'preparing' })) };
  const setup = new SetupService(store, control as unknown as ChertControl, seal, hooks, options.callsEnabled ?? true, new Set(options.pilot === false ? [] : [projectId]), 'https://kindroid.example', options.setupEnabled ?? false, options.outboundEnabled ?? true,options.voiceOptions??[]);
  return { store, seal, binding, grant, scope, sessionId, control, hooks, setup };
}

describe('Kindroid setup and authorization', () => {
  it('persists only configured voice choices on the owning paired connection', async()=>{
    const f=await fixture({callsEnabled:false,voiceOptions:[{id:'eleven-george',label:'George',provider:'elevenlabs'},{id:'eleven-sarah',label:'Sarah',provider:'elevenlabs'}]});
    await f.setup.setVoice(f.sessionId,'connector','eleven-sarah');
    expect((await f.setup.status(f.sessionId)).voiceChoice).toBe('eleven-sarah');
    await expect(f.setup.setVoice(f.sessionId,'connector','untrusted-voice-id')).rejects.toThrow('invalid_voice');
    expect((await f.setup.bindingForSession(f.sessionId)).voiceChoice).toBe('eleven-sarah');
    await expect(f.setup.setVoice(randomUUID(),'connector','eleven-george')).rejects.toThrow('session_expired');
    await f.setup.disconnect(f.sessionId);
    await expect(f.setup.setVoice(f.sessionId,'connector','eleven-george')).rejects.toThrow('connection_disabled');
  });


  it('opens public setup with no pilot, pairs without routing, and permits revocation', async () => {
    const f = await fixture({ setupEnabled: true, callsEnabled: false, pilot: false });
    await f.store.delete('bindings',f.binding.id);
    const session = randomUUID();
    expect(await f.setup.status()).toMatchObject({ step: 'start', setupAvailable: true });
    await f.setup.startLogin(session); await f.setup.pollLogin(session);
    expect((await f.setup.status(session)).step).toBe('kin');
    await f.setup.selectKin(session,'selected-kin','Test Kin','connector');
    const selected=await f.setup.bindingForSession(session);
    const appToken=f.seal.open(selected.pairing!.appToken,fieldAad(selected.id,'appToken'));
    const turns=new TurnService({store:f.store,seal:f.seal});
    await turns.register(`Bearer ${appToken}`,{appInstanceId:randomUUID(),kinId:'selected-kin',webhookUrl:'https://in.kinusercontent.com/synthetic-public-setup'});
    await turns.close();
    expect(await f.setup.status(session)).toMatchObject({ step: 'pair', paired: true, callsEnabled: false, activationAvailable: false, outboundAvailable: false, notice: 'calls_paused' });
    f.control.lines.mockClear();
    await expect(f.setup.activate(session)).rejects.toThrow('calls_paused');
    await expect(f.setup.requestCallback(session)).rejects.toThrow('calls_paused');
    for (const call of [f.control.lines, f.control.allowance, f.control.enroll, f.control.activate, f.control.registerPairing, f.hooks.callback]) expect(call).not.toHaveBeenCalled();
    expect((await f.store.get<Binding>('bindings',selected.id))?.status).toBe('setup');
    await f.setup.disconnect(session); await f.setup.finishDisconnect(selected.id);
    expect((await f.setup.status(session)).step).toBe('disconnected');
    expect(f.control.revokeGrant).toHaveBeenCalledWith(f.grant.refresh);
  });

  it('keeps setup paused by default with an empty allowlist', async () => {
    const f = await fixture({ pilot: false });
    expect(await f.setup.status()).toMatchObject({ setupAvailable: false, notice: 'pilot_paused' });
    await expect(f.setup.startLogin(randomUUID())).rejects.toThrow('pilot_paused');
    expect(f.control.startLogin).not.toHaveBeenCalled();
  });

  it.each([{ callsEnabled: true, pilot: false }, { callsEnabled: false, pilot: true }])('does not activate a public binding outside the call gate: %j', async options => {
    const f = await fixture({ ...options, setupEnabled: true });
    await expect(f.setup.activate(f.sessionId)).rejects.toThrow('calls_paused');
    for (const call of [f.control.allowance, f.control.enroll, f.control.activate, f.control.registerPairing]) expect(call).not.toHaveBeenCalled();
  });

  it.each([{ callsEnabled: false }, { pilot: false }, { outboundEnabled: false }])('blocks new consent but permits disabling existing consent when unavailable: %j', async options => {
    const f = await fixture(options);
    await f.store.mutate<Binding>('bindings',f.binding.id,b=>({...b,status:'ready'}));
    const policy = { enabled: true, timezone:'UTC',quietStart:'22:00',quietEnd:'08:00' };
    await expect(f.setup.setPolicy(f.sessionId,policy)).rejects.toThrow('calls_paused');
    expect(f.control.setPolicy).not.toHaveBeenCalled();
    await f.setup.setPolicy(f.sessionId,{...policy,enabled:false});
    expect(f.control.setPolicy).toHaveBeenCalledWith(f.grant.access,{...policy,enabled:false});
    expect((await f.setup.status(f.sessionId)).outboundAvailable).toBe(false);
  });

  async function reconnectFixture() {
    const f = await fixture(); await f.setup.activate(f.sessionId);
    await f.store.mutate<Binding>('bindings', f.binding.id, b => ({ ...b, outbound: { enabled: true, timezone: 'America/New_York', quietStart: '22:00', quietEnd: '08:00', dailyCap: 3, cooldownSeconds: 3600, version: 20 } }));
    const session = randomUUID(); await f.setup.startLogin(session);
    const grant = { ...f.grant, access: 'new-private-access', refresh: 'new-private-refresh' };
    f.control.pollLogin.mockResolvedValue({ status: 'approved', grant, projectName: 'Test project' });
    f.control.registerPairing.mockClear();
    return { ...f, reconnectSession: session, nextGrant: grant };
  }

  it('registers the existing pairing under a new grant and resets callback consent on reconnect', async () => {
    const f = await reconnectFixture();
    await f.setup.pollLogin(f.reconnectSession);
    expect(f.control.adoptGrant).toHaveBeenCalledWith(f.nextGrant.access, f.scope.binding_id, 'private-connection');
    expect(f.control.registerPairing).toHaveBeenCalledWith(f.nextGrant.access, f.scope.binding_id, 1);
    expect(f.control.setPolicy).toHaveBeenCalledWith(f.nextGrant.access, { enabled: false, timezone: 'America/New_York', quietStart: '22:00', quietEnd: '08:00' });
    const saved = await f.store.get<Binding>('bindings', f.binding.id);
    expect(saved?.status).toBe('ready'); expect(saved?.outbound).toMatchObject({ enabled: false, version: 1 });
    expect(saved?.pairingGeneration).toBe(1); expect(saved?.pairing?.appInstanceId).toBe(f.binding.pairing?.appInstanceId);
    expect((await f.setup.status(f.reconnectSession)).step).toBe('ready');
  });

  it('does not restore ready state when disconnect wins during reconnect pairing', async () => {
    const f = await reconnectFixture(); const paired = deferred<void>();
    f.control.registerPairing.mockImplementationOnce(() => paired.promise);
    const reconnect = f.setup.pollLogin(f.reconnectSession); void reconnect.catch(() => {});
    await until(() => f.control.registerPairing.mock.calls.length === 1);
    const disconnect = f.setup.disconnect(f.sessionId);
    await until(async () => (await f.store.get<Binding>('bindings', f.binding.id))?.status === 'disconnecting');
    paired.resolve(); await expect(reconnect).rejects.toThrow(); await disconnect;
    expect((await f.store.get<Binding>('bindings', f.binding.id))?.status).toBe('disconnecting');
    expect(f.control.revokeGrant).toHaveBeenCalledWith(f.nextGrant.refresh);
    expect((await f.store.get<Binding>('bindings', f.binding.id))?.outbound?.enabled).toBe(false);
  });

  it('discards a late callback-consent response from the grant replaced by reconnect', async () => {
    const f = await reconnectFixture(); const old = deferred<OutboundPolicy>();
    f.control.setPolicy.mockImplementationOnce(() => old.promise);
    const enable = f.setup.setPolicy(f.sessionId, { enabled: true, timezone: 'UTC', quietStart: '22:00', quietEnd: '08:00' }); void enable.catch(() => {});
    await until(() => f.control.setPolicy.mock.calls.length === 1);
    await f.setup.pollLogin(f.reconnectSession);
    old.resolve({ enabled: true, timezone: 'UTC', quietStart: '22:00', quietEnd: '08:00', version: 21, dailyCap: 3, cooldownSeconds: 3600 });
    await expect(enable).rejects.toThrow('connection_changed');
    expect((await f.store.get<Binding>('bindings', f.binding.id))?.outbound).toMatchObject({ enabled: false, version: 1 });
  });

  it('does not replace a newly adopted grant with a late refresh of the previous grant', async () => {
    const f = await reconnectFixture(); const refreshed = deferred<KindroidGrant>();
    await f.store.mutate<Binding>('bindings', f.binding.id, b => ({ ...b, grant: f.seal.seal(JSON.stringify({ ...f.grant, expiresAt: 0 }), fieldAad(b.id, 'grant')) }));
    f.control.refreshGrant.mockImplementationOnce(() => refreshed.promise);
    const token = f.setup.token(f.binding.id); void token.catch(() => {});
    await until(() => f.control.refreshGrant.mock.calls.length === 1);
    await f.setup.pollLogin(f.reconnectSession);
    refreshed.resolve({ ...f.grant, access: 'late-old-access', refresh: 'late-old-refresh' });
    await expect(token).rejects.toThrow('connection_changed');
    const saved = await f.store.get<Binding>('bindings', f.binding.id);
    expect(JSON.parse(f.seal.open(saved!.grant, fieldAad(f.binding.id, 'grant'))).access).toBe(f.nextGrant.access);
  });

  it('starts bounded sign-in with encrypted device credentials and exposes only the public login fields', async () => {
    const f = await fixture(); const session = randomUUID();
    await f.setup.startLogin(session);
    const stored = JSON.stringify(await f.store.get('setups', session));
    expect(stored).not.toContain('private-device-code');
    expect(await f.setup.status(session)).toEqual({ step: 'signin', login: { url: 'https://chert.example/verify', code: 'TEST-CODE', expiresAt: expect.any(Number) } });
    await f.setup.startLogin(session); expect(f.control.startLogin).toHaveBeenCalledOnce();
  });

  it('rejects an approved grant outside the pilot and revokes it', async () => {
    const f = await fixture(); const session = randomUUID(); await f.setup.startLogin(session);
    f.control.pollLogin.mockResolvedValue({ status: 'approved', grant: { ...f.grant, projectId: randomUUID() }, projectName: 'Other' });
    await expect(f.setup.pollLogin(session)).rejects.toThrow('pilot_invite_required');
    expect(f.control.revokeGrant).toHaveBeenCalledWith(f.grant.refresh);
    expect((await f.store.get<Setup>('setups', session))?.bindingId).toBeUndefined();
  });

  it('never replaces an occupied line when enabling calls', async () => {
    const f = await fixture();
    f.control.connectors.mockResolvedValue([{ scope: { ...f.scope, binding_id: randomUUID() }, state: 'active' }]);
    await expect(f.setup.activate(f.sessionId)).rejects.toThrow('line_occupied');
    expect(f.control.enroll).not.toHaveBeenCalled(); expect(f.control.activate).not.toHaveBeenCalled();
    expect((await f.store.get<Binding>('bindings', f.binding.id))?.status).toBe('setup');
  });

  it('enrolls, activates and registers the exact pairing before making the binding ready', async () => {
    const f = await fixture(); await f.setup.activate(f.sessionId);
    expect(f.control.enroll).toHaveBeenCalledWith(f.grant.access, f.binding.projectId, f.binding.lineId, 'kindroid-connector');
    expect(f.control.activate).toHaveBeenCalledWith(f.grant.access, f.binding.projectId, f.scope.binding_id, null, 1);
    expect(f.control.registerPairing).toHaveBeenCalledWith(f.grant.access, f.scope.binding_id, 1);
    const stored = await f.store.get<Binding>('bindings', f.binding.id);
    expect(stored?.status).toBe('ready'); expect(stored?.connection).not.toBe('private-connection');
    expect(stored?.outbound?.enabled ?? false).toBe(false);
    expect(f.hooks.changed).toHaveBeenCalledOnce();
  });

  it('requires app registration before enrollment and hides its credential after pairing', async () => {
    const f = await fixture();
    expect((await f.setup.status(f.sessionId)).appToken).toBeUndefined();
    await f.store.mutate<Binding>('bindings', f.binding.id, (b) => { delete b.pairing!.appInstanceId; return b; });
    expect((await f.setup.status(f.sessionId)).appToken).toBe('private-app-token');
    await expect(f.setup.activate(f.sessionId)).rejects.toThrow('pairing_required');
    expect(f.control.enroll).not.toHaveBeenCalled();
  });

  it('blocks work before disconnect cleanup and clears pairing and sealed credentials only after cleanup', async () => {
    const f = await fixture(); await f.setup.activate(f.sessionId);
    await f.setup.disconnect(f.sessionId);
    const pending = await f.store.get<Binding>('bindings', f.binding.id);
    expect(pending?.status).toBe('disconnecting'); expect(pending?.pairingGeneration).toBe(2);
    expect(f.hooks.disconnect).toHaveBeenCalledWith(f.binding.id);
    await expect(f.setup.requestCallback(f.sessionId)).rejects.toThrow();
    await f.setup.finishDisconnect(f.binding.id);
    const finished = await f.store.get<Binding>('bindings', f.binding.id);
    expect(finished?.status).toBe('disconnected'); expect(finished?.grant).toBe(''); expect(finished?.phone).toBe('');
    expect(finished?.pairing).toBeUndefined(); expect(finished?.connection).toBeUndefined();
    expect(f.control.revokeGrant).toHaveBeenCalledWith(f.grant.refresh);
  });

  it('does not reactivate a binding disconnected while enrollment is in flight', async () => {
    const f = await fixture(); const enrolled = deferred<Awaited<ReturnType<typeof f.control.enroll>>>();
    f.control.enroll.mockImplementation(() => enrolled.promise);
    const activation = f.setup.activate(f.sessionId); void activation.catch(() => {});
    await until(() => f.control.enroll.mock.calls.length === 1);
    const disconnecting = f.setup.disconnect(f.sessionId);
    await until(async () => (await f.store.get<Binding>('bindings', f.binding.id))?.status === 'disconnecting');
    enrolled.resolve({ scope: f.scope, credentials: { connection: 'late-connection', recovery: 'late-recovery' } });
    await expect(activation).rejects.toThrow('connection_disabled');
    await disconnecting;
    expect(f.control.activate).not.toHaveBeenCalled();
    expect((await f.store.get<Binding>('bindings', f.binding.id))?.status).toBe('disconnecting');
  });

  it('does not replace an app that registers while Kin selection is checking idleness', async () => {
    const f = await fixture();
    await f.store.mutate<Binding>('bindings', f.binding.id, (b) => { delete b.pairing!.appInstanceId; delete b.pairing!.webhook; return b; });
    const idle = deferred<never[]>(); const opened = vi.spyOn(f.store, 'openCalls').mockImplementationOnce(() => idle.promise);
    const selection = f.setup.selectKin(f.sessionId, 'different-kin', 'Other Kin', 'connector'); void selection.catch(() => {});
    await until(() => opened.mock.calls.length === 1);
    await f.store.mutate<Binding>('bindings', f.binding.id, (b) => { b.pairing!.appInstanceId = randomUUID(); b.pairing!.webhook = 'sealed-webhook'; return b; });
    idle.resolve([]);
    await expect(selection).rejects.toThrow();
    expect((await f.store.get<Binding>('bindings', f.binding.id))?.kinId).toBe('selected-kin');
  });

  it('rejects a refreshed grant that changes the verified owner', async () => {
    const f = await fixture();
    await f.store.mutate<Binding>('bindings', f.binding.id, (b) => ({ ...b, grant: f.seal.seal(JSON.stringify({ ...f.grant, expiresAt: 0 }), fieldAad(b.id, 'grant')) }));
    f.control.refreshGrant.mockResolvedValue({ ...f.grant, phone: '+15555550102' });
    await expect(f.setup.token(f.binding.id)).rejects.toThrow('grant_scope_changed');
    expect(f.control.enroll).not.toHaveBeenCalled();
  });

  it('rejects a voice change after disconnect wins the idle-check race', async () => {
    const f = await fixture();
    const idle = deferred<never[]>(); const opened = vi.spyOn(f.store, 'openCalls').mockImplementationOnce(() => idle.promise);
    const change = f.setup.setVoice(f.sessionId, 'native'); void change.catch(() => {});
    await until(() => opened.mock.calls.length === 1);
    await f.setup.disconnect(f.sessionId); idle.resolve([]);
    await expect(change).rejects.toThrow();
    const binding = await f.store.get<Binding>('bindings', f.binding.id);
    expect(binding?.voice).toBe('connector'); expect(binding?.status).toBe('disconnecting');
  });

  it('does not restore outbound settings when a policy response arrives after disconnect', async () => {
    const f = await fixture(); await f.setup.activate(f.sessionId);
    const policy = { enabled: true, timezone: 'America/New_York', quietStart: '22:00', quietEnd: '08:00' };
    const saved = deferred<{ enabled: boolean; timezone: string; quietStart: string; quietEnd: string; dailyCap: number; cooldownSeconds: number; version: number }>();
    f.control.setPolicy.mockImplementation(() => saved.promise);
    const change = f.setup.setPolicy(f.sessionId, policy); void change.catch(() => {});
    await until(() => f.control.setPolicy.mock.calls.length === 1);
    await f.setup.disconnect(f.sessionId);
    saved.resolve({ ...policy, dailyCap: 3, cooldownSeconds: 3600, version: 1 });
    await expect(change).rejects.toThrow();
    expect((await f.store.get<Binding>('bindings', f.binding.id))?.outbound?.enabled ?? false).toBe(false);
  });

  it('retains a newer opt-out when an older enable response arrives late', async () => {
    const f = await fixture(); await f.setup.activate(f.sessionId);
    const policy = { enabled: true, timezone: 'America/New_York', quietStart: '22:00', quietEnd: '08:00' };
    const oldResponse = deferred<{ enabled: boolean; timezone: string; quietStart: string; quietEnd: string; dailyCap: number; cooldownSeconds: number; version: number }>();
    f.control.setPolicy.mockImplementationOnce(() => oldResponse.promise);
    const enable = f.setup.setPolicy(f.sessionId, policy);
    await until(() => f.control.setPolicy.mock.calls.length === 1);
    f.control.setPolicy.mockResolvedValue({ ...policy, enabled: false, dailyCap: 3, cooldownSeconds: 3600, version: 2 });
    await f.setup.setPolicy(f.sessionId, { ...policy, enabled: false });
    oldResponse.resolve({ ...policy, dailyCap: 3, cooldownSeconds: 3600, version: 1 });
    await enable;
    const binding = await f.store.get<Binding>('bindings', f.binding.id);
    expect(binding?.outbound?.enabled).toBe(false); expect(binding?.outbound?.version).toBe(2);
  });
});
