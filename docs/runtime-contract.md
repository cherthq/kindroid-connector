# Private runtime proof contract

Status: implementation contract for a private experiment, not a production service.
This proof has no phone numbers, Chert grants, FaceTime transport, or dial capability.
It proves app registration and the separate streaming return path before those integrations.

## Configuration and trust

The receiver has one configured binding UUID and Kin ID. An operator token controls
experiments; a different app token is entered only in Kindroid's service-token field.
The app gets a generated `config.json` with `connectorOrigin` (public HTTPS origin),
`bindingId`, `kinId`, and `verificationKey` (Ed25519 public key PEM).
Neither token nor the Kindroid account API key is in that file or the app archive.
The app uses `Bearer {{secret:chert}}` only at the configured origin and
`Bearer {{secret:kindroid}}` only at `https://api.kindroid.ai`.
All outbound HTTP uses `redirect: "error"`. Registration URLs must have HTTPS,
exact host `in.kinusercontent.com`, no credentials, no port, no fragment or query,
and a nonempty path. Signed envelopes are verified before claim or chat access.

## App endpoints

Every app request requires the app bearer token. JSON only, except no body on GET.
Errors expose fixed codes only; never upstream response bodies or conversation text.

- `POST /v1/apps/register`: `{appInstanceId, kinId, webhookUrl}`. Persist a random UUID
  app instance with `kin files`; obtain the address with `kin address turns`. Register
  on the user-only pair action. Response `{ok:true,bindingId}`. Repeating identical
  registration is safe; replacement or another Kin is refused. Revocation is terminal.
- `POST /v1/turns/:turnId/claim`: `{bindingId,callId,generation,kinId,appInstanceId}`.
  Response `{execute:true}` for the first durable claim, `{execute:false}` for a repeat.
  Only an active, unexpired, matching turn can be claimed. The app sends the user's
  message to Kindroid ONLY after `execute:true`. An uncertain claim is never retried
  into a new message. Check the bound Kin is attached before claiming.
- `POST /v1/turns/:turnId/events`: the same identity fields plus `sequence` (integer,
  starts at 0), and one of `{type:"phrase",text}`, `{type:"complete"}`,
  `{type:"error",code}` or `{type:"audio",mimeType:"audio/mpeg",base64}`.
  `code` is a fixed enum: `rate_limited`, `subscription`, `authentication`,
  `upstream_error`, `stream_error`, `transport_error`, `native_voice_error`,
  `runtime_error`. Events must arrive in order; identical duplicates are accepted,
  conflicting duplicates or gaps are refused. Responses `{ok:true,duplicate:boolean}`.
  Native mode sends one whole-reply audio event instead of phrase events. All modes
  end with complete/error. Callback retries, if used, keep the same sequence/body.
  Limit each phrase to 8,000 chars, total reply to 50,000 chars and MP3 to 4 MiB.
  Do not retry the Kindroid send-message POST. A late callback after cancellation,
  revocation, expiry, or restart is refused.

## Signed turn delivery

Receiver POSTs JSON `{payload,signature}` to the registered address. `payload` is
base64url UTF-8 JSON; `signature` is base64url Ed25519 signature over the exact ASCII
payload. No network address or credential is accepted from the signed turn body.

Decoded payload:

```json
{
  "v": 1,
  "type": "turn",
  "bindingId": "UUID",
  "callId": "UUID",
  "turnId": "UUID",
  "kinId": "selected Kin ID",
  "appInstanceId": "UUID",
  "generation": 1,
  "nonce": "UUID",
  "issuedAt": 0,
  "expiresAt": 0,
  "text": "owner's finalized test utterance",
  "voice": "connector"
}
```

Times are UTC epoch milliseconds. TTL is at most 120 seconds. Reject future issue
times beyond 5 seconds, expired envelopes, invalid UUIDs, unsupported fields/types,
wrong binding/Kin/app, and invalid signatures. `voice` is `connector` or `native`.
The proof's `callId` identifies a synthetic experiment session, never a real call.
Replay defense is the receiver's durable one-use claim, not an in-memory nonce set.

## Operator endpoints

These require the distinct operator bearer token; unauthed requests return 404.
No browser cookies or cross-origin browser interface is provided.

- `GET /operator/status`: IDs, registration/revocation state, counts and timing summaries
  only. No webhook address, text, audio, or tokens.
- `POST /operator/turns`: `{text,voice}` creates one durable turn, signs and dispatches
  exactly once, returns 202 `{turnId,callId,state}`. A concurrent active turn is refused.
  A transport timeout is uncertainty, not permission to resend. No automatic dispatch
  retry. Operator request replay is addressed by required `Idempotency-Key` UUID.
- `POST /operator/cancel`: invalidate the active synthetic session and its queued work.
  For uncertain work, inspect the actual Kin chat and confirm the app stopped first.
  Cancellation does not undo a message or automatically retry it.
- `POST /operator/revoke`: permanently revoke pairing and cancel pending work.
- `GET /operator/turns/:turnId`: counts, timings and state, no conversation payload.
- `GET /operator/turns/:turnId/audio`: authenticated temporary MP3 for native listening;
  `Cache-Control: no-store`. Revocation, cancellation and expiry deny access. Starting
  another experiment deletes prior audio; only the latest MP3 is retained.
- `GET /healthz`: static liveness only.

The receiver stores state atomically under AES-256-GCM with a private local key and
file permissions 0600; only one process may own it. On restart, unfinished turns become
uncertain and are never redispatched; old callbacks are rejected. This is a bounded,
single-binding proof store, not the eventual production Postgres implementation.
An uncertain send continues to block new work across restart and expiry until explicit
operator reconciliation/cancellation. A leftover process lock is never stolen;
verify the former process has stopped before manually removing it.
Timings measure dispatch/claim/first phrase/native upload only. They do not measure
audible FaceTime response latency and must never be reported as that metric.
