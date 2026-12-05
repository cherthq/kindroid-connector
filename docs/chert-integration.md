# Chert integration dependency

Status: implemented in the coordinated Chert Kindroid authorization branch; deployment and physical-device acceptance remain separate gates. The original runtime proof passed. This document records the design requirements against which the callable private pilot is validated.

## Verified starting point

Reviewed the available `origin/main` references: Nomi connector `75b044756a02f0c7857e80ec71449a3a7d77f5a5` and Chert `b11a7e0d58dec82254ca743b9e39f3e69aa67845`. A source revision is not evidence of its deployed revision.

- Nomi's [control client](https://github.com/cherthq/nomi-connector/blob/75b044756a02f0c7857e80ec71449a3a7d77f5a5/src/chert/control.ts) uses Nomi-specific login, token, refresh, revoke and request endpoints. Its grants bind a project, line and verified phone; they are not general project API keys.
- Chert's [Nomi allowlist](https://github.com/cherthq/chert-facetime/blob/b11a7e0d58dec82254ca743b9e39f3e69aa67845/control-plane/src/lib/facetime/nomi-access.ts) permits connector management, shared messages and individual call reads. It does **not** authorize outbound call creation.
- The [Nomi grant migration](https://github.com/cherthq/chert-facetime/blob/b11a7e0d58dec82254ca743b9e39f3e69aa67845/control-plane/supabase/migrations/20261205043908_nomi_connector_grants.sql) provides hashed credentials, encrypted phone storage, rotation, membership revocation and relay credential revocation. Extend these guarantees for Kindroid without expanding Nomi access.
- Chert's [outbound implementation](https://github.com/cherthq/chert-facetime/blob/b11a7e0d58dec82254ca743b9e39f3e69aa67845/control-plane/src/lib/facetime/outbound-customer-managed.ts) looks up an existing call by project, line, idempotency key and input before creating one. Its optional busy queue returns HTTP 202 when no call yet exists. The pilot must use `when_busy: "fail"`.
- Nomi's voice interface returns a whole string. Its first-audio metric can include a thinking cue. Streamed Kindroid phrases and first substantive reply audio need new interfaces and measurements.

## Authorization and API boundary

Use three separate credentials: the connector's Chert client credential, the owner's scoped Chert grant, and a per-installation app pairing credential. The app never receives the owner grant, connector relay credential, project API key or database credentials. The Kindroid account key stays in Kindroid's service-token field scoped to `api.kindroid.ai`; neither Chert nor this connector accepts it.

Proposed Chert routes use `/api/v1/kindroid/` and distinct token audiences/types. Register each route with the typed principal mechanism. Keep the generic calls route and all Nomi routes compatible.

| Operation | Principal and constraints |
| --- | --- |
| Login, approve, token, refresh, revoke | Derive project membership from the signed-in owner; approve one eligible line and current verified phone. Short-lived access, bounded refresh replay, server-side revocation and no generic CLI redemption. |
| Read line, allowance and connector state | The Kindroid owner grant selects its own project and line. Return only required fields. |
| Enroll, activate, drain, revoke connector | Restrict to this grant's Kindroid connector on its approved line. Refuse an already assigned line; reconnection requires fresh owner proof and possession of the existing binding credential. |
| Read or end call | Require the grant's line **and** a call recorded as belonging to its binding. A shared line alone is not sufficient authorization. |
| Update outbound policy | Verified owner session only; the app cannot enable calling, change quiet hours or replace the destination. |
| Create owner callback | Connector client plus owner grant; strict body contains the persisted request ID, pairing generation and prepared call-scoped media reference. Reject destination, project, line, group/video and queue overrides. Resolve them server-side. |

The app calls the connector's authenticated action endpoint with a stable request ID. The connector validates the current pairing and forwards the request through the owner-only Chert route. Chert enforces the authoritative policy before internally using the existing outbound implementation. The action accepts no destination argument. A requested callback and a proactive callback use the same opt-in and safety limits; an app-supplied trigger label cannot bypass them.

App registration must prove possession of a short-lived, single-use pairing capability and bind one app instance, Kin ID and webhook address. Restrict the address to the verified Kindroid webhook host/path format, disallow redirects and arbitrary network destinations, and confirm possession using the documented app authentication mechanism. Do not assume an app-provided Kin ID alone proves identity. Validate this flow in the runtime proof before fixing its production contract.

Authenticate every app result with its pairing credential and bind the signed envelope to protocol version, binding, pairing generation, call, turn, sequence, expiration and body digest. Allow an exact duplicate to return its prior result; reject changed replays, stale generations, expired work and cross-binding results. Persist replay protection in production. Never log credentials, webhook secrets, transcripts or generated audio.

## Durable state and migrations

Create additive migrations in the repository that owns each store. Generate migration filenames using the installed CLI. Do not apply migrations as a side effect of merging code.

| Owner | New state |
| --- | --- |
| Chert | Kindroid grants: user/project/line, verified-phone reference or encrypted phone plus hash, access/refresh hashes and expirations, revocation, connector association. |
| Chert | Outbound policy: grant/binding, enabled default false, policy version, IANA timezone, quiet-hours interval, cooldown, daily cap. |
| Chert | Callback journal: unique `(binding_id, request_id)`, pairing/policy generation, request digest, admission time, durable reservation, call ID, terminal reason and reconciliation status. |
| Connector | App pairing: binding, app instance, selected Kin, approved webhook, sealed credential, generation, expiration/revocation. |
| Connector | Call/turn journal: unique call/turn IDs, send intent, delivery uncertainty, reply completion, last accepted sequence, playback generation and cleanup state. |
| Connector | Cleanup work: room/call references and retry state, so a crash cannot permanently abandon prepared media. |

Keep callback admission and policy enforcement in the same Chert transaction. Lock resources consistently with existing project/line/grant locks; acquire policy/request rows afterward. Use unique constraints for request deduplication and a binding reservation for the one-active-call rule, while retaining Chert's shared-line arbitration. Reserve cap/cooldown capacity atomically; count an admitted dial attempt even if unanswered, and never reset it by replaying an action. Unknown outcomes keep their reservation until reconciled. Compute quiet hours and day boundaries from the stored IANA timezone, including midnight and daylight-saving changes; a timezone edit must not erase prior attempts or cooldown.

Index foreign keys and the journal's pending-work queries. Enable RLS on exposed-schema tables, revoke table/function access from `PUBLIC`, `anon` and `authenticated`, and grant only required backend access. Prefer security-invoker functions with fixed search paths. The authenticated application must still enforce ownership because backend credentials bypass RLS. These boundaries follow the [Supabase RLS](https://supabase.com/docs/guides/database/postgres/row-level-security) and [database function](https://supabase.com/docs/guides/database/functions) guidance.

## Callback state machine and revocation

1. Authenticate, validate the current pairing and claim the request ID. A replay with the same digest returns existing state; a different digest is a conflict. Check opt-in, quiet hours, cooldown, daily cap, remaining minutes and line eligibility before reserving work.
2. Prepare one room and join the agent. Persist its identity and sealed media credentials before submitting the outbound request. Do not recreate a room or substitute credentials on an ambiguous retry.
3. Immediately before creating the dial command, recheck policy, pairing/grant revocation, membership, allowance and line readiness. Make this check atomic with call admission; a check followed by a separate unguarded create is insufficient.
4. Record `dial_pending` before the external effect. Resolve the verified phone server-side and use a deterministic idempotency key for that request. Return actual accepted/ringing/answered/terminal states only when supported by control-plane evidence.
5. On timeout or crash, reconcile the existing request/call. Do not automatically redial. Keep ambiguous outcomes explicit; if lookup cannot prove a safe state, require a new deliberate owner action after resolution. Decline, missed call and busy are terminal for that request.
6. End media and delete its room idempotently for every terminal path, including preparation failure, cancellation and restart recovery. Retry cleanup, not dialing.

Disabling outbound increments the policy generation and cancels all pending attempts, without interrupting an already answered call. Disconnect revokes both grants and pairing, increments pairing generation, rejects queued turns and ends active media. Implement cancellation through the control-plane command lifecycle and recheck at the last available dispatch boundary. Test the disable-versus-dispatch race: once the physical dial has already begun, cancel/end that call instead of claiming it was prevented. If the existing command/worker contract cannot honor cancellation before dialing, that gap blocks callback release.

## Compatibility rollout and release evidence

1. Finish the runtime proof first: authenticated registration, one main-chat exchange, ordered phrase delivery under actual permissions, and native MP3 return. Preserve observed limits instead of assuming streaming works.
2. Implement Chert additions behind separate signup and outbound switches, both off by default. Add migrations with short lock timeouts; test against production-like volume, existing Nomi grants and generic connector paths. Preserve existing API envelopes and routes.
3. Deploy compatible code and explicitly apply reviewed migrations before enabling the private allowlist. Keep one connector replica and no overlapping holders. Persist state before enabling any real callback.
4. Exercise deterministic auth/replay/race tests; real Postgres concurrency, rollback and restart tests; and supervised physical-device calls. Include revoked membership, old pairing replay, duplicate action, disable during preparation/dispatch, busy, no answer, decline, network loss and partial stream. Verify one dial at most and eventual room cleanup for each action.
5. Measure time from caller's last word to substantive reply heard on the phone for both voices, separating cold starts, steady turns and interruptions. Do not count greetings/cues. Record latency distributions, credit use, normal-chat persistence and repeat-call behavior.
6. Disable outbound immediately on duplicate/unauthorized dialing or revocation failures. Stop new work, cancel pending commands, reconcile active calls and drain rooms before rolling code back. Retain additive schema and journal evidence; rollback must not delete uncertainty records or reset idempotency keys.

Production readiness requires recorded deployed revisions, migration receipts, passed checks, measured call quality and a list of remaining physical-device tests. Proactive action selection and App Library approval are separate gates; neither is established by mock tests or requested callbacks.
