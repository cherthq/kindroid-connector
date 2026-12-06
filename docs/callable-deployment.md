# Callable connector deployment and acceptance

## Release boundary

The service implements Chert-scoped onboarding, owner-only inbound audio, signed
Kin turns, connector/native audio, and explicit opt-in callbacks. Automated tests
and a successful HTTP deployment are not evidence of a successful iPhone call.
Keep the public launch on hold until the physical acceptance record below is complete.

A participating subscriber installs the private generated app. Pairing credentials
are displayed only in the signed-in setup session and entered into Kindroid's Chert
service-token field. The account-wide Kindroid key is entered only into Kindroid's
`api.kindroid.ai` service-token field. Bundles contain public configuration and code,
not keys, phone numbers, grant tokens, private webhook URLs, or database credentials.

## Deployment

- Build from a verified commit. Use Node 22 on Debian with ffmpeg, the locked
  dependencies, original `assets/` bytes, and the `app/` sources for private bundles.
- Provision a separate PostgreSQL database. `npm run db:migrate` explicitly applies
  the connector schema; startup only verifies it. Railway runs that command as its
  pre-deploy step. Chert's migrations are managed separately in the Chert repository.
- Configure `.env.example` fields in the secret store. Reuse approved speech/media
  provider credentials only; issue new sealing and Kindroid client secrets. Never
  log environment values or put them into deployment messages.
- Set one replica. The exclusive database advisory lease rejects overlapping
  processes. Drain/stop the previous holder before replacement; a rolling overlap
  can intentionally fail the new holder's health check. Do not force or steal leases.
- `/health` tests the HTTP process; `/ready` returns 200 only after database recovery,
  relay synchronization, and native VAD prewarm when a call pilot is enabled. Verify both plus setup and image URLs.
- Calls default off. Before a supervised pilot, allowlist the owner in Chert and the
  project here, verify paired binding/verified phone/line, then enable inbound calls.
  Enable callback support separately and leave owner opt-in off until requested.

## Setup and call access

`SETUP_ENABLED=false` is the default. With no project allowlist, new setup is
paused. With `PILOT_PROJECT_IDS` configured, only those Chert-authorized projects
can finish sign-in. Set `SETUP_ENABLED=true` to allow normal Chert-authorized,
eligible accounts/projects to sign in, select a Kin, install the app, and pair it
without joining the call pilot. Chert still verifies line eligibility and ownership.

Calls always require both `CALLS_ENABLED=true` and the binding's project in
`PILOT_PROJECT_IDS`; an empty allowlist denies every call. This applies to remote
line activation, relay membership, inbound offers/replays, and outbound requests.
`OUTBOUND_ENABLED=true` and owner consent are additional callback requirements.
Public setup never implies call access, even if calls are enabled for another project.
Reconnecting an already enrolled binding still adopts its existing scoped Chert
grant; Chert may require pilot eligibility for that existing binding. Disconnect
and revoke the old connection before starting a new setup-only pairing.

For setup-only deployment use `SETUP_ENABLED=true`, `CALLS_ENABLED=false`, and
`OUTBOUND_ENABLED=false`. Pairing finishes with “Setup complete; calls paused.”
It performs no line enrollment, activation, or allowance reservation. Users can
disconnect their paired app while calls remain paused. Voice model prewarm is
skipped until a nonempty call pilot is enabled. All three flags require restart.

## Failure and cleanup

A sent chat turn is never automatically resent. Interrupted playback stops locally,
while authenticated terminal callbacks can reconcile the same upstream turn. Restart
or an ambiguous unresolved send blocks new turns until explicit history reconciliation.
Do not clear journal rows or create a replacement turn to bypass this uncertainty.
After stopping the connector, inspecting the actual Kin chat history, and waiting
for the signed turn expiry, an authorized operator can run:

```sh
npm run turn:reconcile -- --binding BINDING_UUID --turn TURN_UUID --history-reviewed
```

The CLI uses the configured database/sealing credentials, refuses a running holder,
and only clears the expired uncertain turn. It never sends a message. Restart the
connector afterward.

Callback request IDs persist before dispatch. An uncertain dial is queried by ID,
never POSTed again. Denial, no answer and decline never trigger redial. The Chert
control plane enforces verified destination, pairing/policy generation, quiet hours,
cooldown, daily cap, allowance and one active line atomically at admission.

Disconnect disables the pairing immediately, stops media, reconciles any pending
callback, and revokes the scoped grant once cleanup completes. Cleanup retries only
end existing calls and delete rooms. Secrets remain sealed at rest. Native audio is
memory-only on this service and decoded without filesystem/network input protocols.

For rollback, turn off outbound and new calls, drain media, preserve journals and
additive schema, stop the holder, then deploy the last compatible commit. An unresolved
callback must remain visible and blocked until the same request is reconciled.

## Physical acceptance record — pending

Record deployed connector/Chert SHAs, applied migration names, phone/iOS version,
selected voice, timestamps, result, and cleanup evidence for each test:

1. Safari onboarding and pairing; desktop QR; saved contact; verified-owner inbound
   call and rejection from another caller. A spoken detail appears in normal Kin chat
   and is recalled on a second call.
2. Both voices on matching prompts, cold/steady turns, long replies, and interruptions.
   Measure from the last spoken word to the first substantive reply heard on the
   iPhone. Greetings and cues do not count. Record audio-credit consumption separately.
3. Owner-requested callback and actual Kin action. Then separately verify a Kin-chosen
   proactive text action; do not advertise spontaneity based on manual action tests.
4. Off, quiet hours, cooldown, cap, low allowance, busy line, duplicate action, no answer,
   decline, hangup, revoke during preparation, relay reconnect, and restart recovery.
   Verify no duplicate dial and eventual terminal call/room cleanup.
5. Native voice sample in the Kindroid panel with explicit credit disclosure; connector
   voice sample in web setup. Verify real iMessage unfurl and original 894×644 artwork.

Connector reply-audio timings are backend estimates only. They exclude greetings and
cues and are stored as numeric call metrics; the handset measurement is the acceptance
metric. App Library publication remains a separate reviewed distribution step.

## Local validation evidence, December 5, 2026

Automated coverage includes the original proof, real exported app archive, signed
production turns, native preview action, onboarding/CSRF, reconnect consent races,
inbound and outbound lifecycle integration, audio decoding, and log redaction.
The isolated PostgreSQL suite actually ran against PostgreSQL16, covering explicit
migration, concurrent claims, rollback, pairing uniqueness and process exclusion.
Native VAD prewarm succeeded on the development machine.

A separate live LiveKit/OpenAI loopback used synthetic microphone speech and a
fixed adapter reply, with no phone dial and no new Kindroid chat message. It reached
the adapter exactly once and returned nonzero audio successfully in one strict run;
its connector-side first-reply estimate was 2,430ms. This excludes Kindroid runtime
latency and is not an iPhone measurement. Two preceding strict runs did not receive
sufficient reply audio; one logged a TTS error after a short partial response. Do
not use the successful repeat to claim stable speech quality. Repeatability and
provider error behavior remain pilot acceptance items. A looser initial check that
counted silence frames was discarded as invalid evidence.

A native media loopback also passed and exited cleanly: one transcribed question,
one adapter invocation, and 24,480 non-silent reply samples (peak 16,947). It played
the earlier synthetic Kindroid MP3 through the real media pipeline. Its 1,577ms
backend estimate excludes generating that cached MP3; it does not establish native
Kindroid or handset latency. No phone dial or new Kindroid chat occurred.
