# Unified guest phone demo release — December 5–6, 2026

The owner explicitly requested the existing test Kin's shared conversation over
iMessage and FaceTime Audio, without a Chert sign-in for visitors. The root page
now combines phone onboarding, inline browser chat and expandable personal-Kin
setup. `/demo` redirects to `/#demo`.

- Runtime source: `b42db2581e60f9865191d75698f30c40c9251f89`, pushed; local checks
  and Node 22/24 CI pass (run `47617351550`).
- Production: https://connector-production-e16ff86e.up.railway.app/
- Railway deployment: `03d3dec7-5554-4b56-9bea-68f948d8a714`, SUCCESS;
  realtime transcription enabled, endpoint/settle 1200/100 ms, relay generation 11.
- Flags: setup, messaging, shared demo and `DEMO_PHONE_ENABLED=true`. General
  customer `CALLS_ENABLED=false`, `OUTBOUND_ENABLED=false`, empty pilot allowlist.
- The previous holder was stopped before replacement; PostgreSQL remains schema 2.
- All 396 local checks passed without skips: 70 proof tests and 326 Vitest tests,
  including nine isolated real PostgreSQL checks. Syntax, typecheck and build passed.
- Guest phone verification, scoped message/call authorization, independent holder
  ownership, uncertain-turn handling, replay/cancellation, durable shared provider
  budgets and browser capability isolation have regression coverage.
- Shared provider requests are capped at six per minute and 60 per daily window
  across browser, iMessage and calls. Calls reserve the shared conversation.
- The browser retains its pending hello phrase across polling and offers an End
  demo session button. Call Kin appears enabled only after phone verification,
  server/relay readiness and an available Kin conversation. No guest capability is
  returned to the browser; it stays encrypted in the server store.

## Physical-test failure and targeted recovery — December 6

The owner reported no response to a Delivered hello text. Read-only evidence
matched the exact native incoming event on the authoritative receiving Mac to
an existing route for the same sender in Chert Internal Testing. A rollback-only
SQL diagnostic confirmed `shared_recipient_conflict`; this deterministic refusal
had stalled shared catch-up at event 620, ahead of the new hello at 621.

The owner explicitly approved switching only their phone to Leilani. A guarded
transaction checked exact sender evidence, owner/admin authority and zero active
calls, then used the existing recipient-revocation operation on that one prior
challenge. Other users and projects were unchanged; no new proof was fabricated.

Backend source `8c667b4f5f18597c6251b01df1616d8537da112c` adds migration
`20261206051115_kindroid_guest_conflict_receipt`, SHA-256
`4c44798181b216c26c3b7024c769d0128032a45d08d16ff291824eb1e70918d4`.
It handles only the definite routing conflict: the attempted new challenge rolls
back, the prior route stays intact, and an idempotent refusal receipt allows later
messages to proceed. The expired guest session reports `phone_already_connected`;
the runtime displays a clear notice. Eleven real PostgreSQL guest checks passed,
including conflict preservation and following-event progress. Final backend source
`7da9c6b32704d2db819cdad58d85ee5f6210a125` passed control-plane CI
`47612237360` (including the actual PostgreSQL regression) and hygiene
`47612237304`; its final change only removes trailing whitespace from the source
migration. The applied SQL digest above remains the deployment record. No Vercel app
rebuild was required: the existing deployed application passes this RPC response.

After verifying the retained native anchor and contiguous tail, an audited,
bounded freshness recovery temporarily raised this line's maximum poll gap from
600 to 1,800 seconds. The authenticated scheduled poll advanced 620 → 621 at
05:13:18 UTC (12:13:18 a.m. Eastern). The normal 600-second limit was immediately
restored; the error is cleared. No cursor reset, skipped event or extended hello
proof was used.

The replacement runtime is SUCCESS; health/readiness, guest start/poll/end and
negative HTTP checks pass again, and relay generation 2 is active. The owner was
asked to refresh and send a fresh hello, then test chat and FaceTime. Acceptance
remains pending until a successful physical reply/call is observed or reported.

## Physical chat confirmation and call-deadline repair

The fresh signed hello verified the phone at 05:13:53 UTC and the backend recorded
its confirmation as sent. The owner then confirmed “chat works”; one actual
scoped incoming chat and sent reply were observed in backend records.

The first admitted FaceTime Audio call did not connect. Production logs recorded
`connector_session_expiry_invalid` (HTTP 422) on the accept decision, followed by
`webhook_timeout_declined`. The runtime clipped its local CallRecord deadline but
not the serialized acceptance/room deadline to the guest's authoritative expiry.
The relay's transit reserve could make that request roughly 250 ms too long even
without clock skew.

The deployed fix clips the acceptance and room expiry to both backend deadlines.
Seven regression cases cover serialized decisions, room expiry, replay, short
guest lifetime, positive/negative clock skew, and unchanged normal customer
behavior. All 358 checks and Node 22/24 CI pass on the final runtime source. The
old holder was stopped after verifying zero active calls; the replacement serves
HTTP 200 health/readiness with relay generation 5 active. The owner was asked to
retry Call Kin using the existing verified session. Audible audio acceptance is
pending that retry; no successful call is claimed here.

## Actual media-token expiry repair — December 6

The owner retried at 12:25 a.m. Eastern and reported FaceTime unavailable. That
call again failed before pickup with `connector_session_expiry_invalid` (422).
Clipping to the guest deadline had fixed only one boundary: the actual media JWT
expires on whole seconds, while the requested guest/room deadline can include
milliseconds. The media adapter discarded the signed grants' expiry values.

The adapter now returns the earlier actual bridge/agent token expiry. Inbound
acceptance and the durable call deadline are clipped to that value, and callbacks
also retain the actual bound. Expiry is rechecked after awaited setup before
accepting or dialing. Five additional regressions use the real media adapters and
real signed JWTs, covering guest/customer inbound, callbacks, replay, and expiry
during preparation. A separate check against Chert's actual credential validator
reproduced the 279-millisecond rejection and confirmed the bounded value fits.
No production credential or external call was used for that contract check.

All 363 checks and Node 22/24 CI pass on the current runtime. Railway reports
SUCCESS, health/readiness return HTTP 200, and relay generation 8 is active.
The subsequent call connected and played the introduction, as detailed below;
duplex conversation is not yet accepted. iMessage is confirmed.

## One audited retry credit

The two pre-pickup failures had consumed the demo attempt quota. Backend source
`8e52468c039b87fa55359c0b64375667c3f27de6` adds the operator-only recovery in
migration `20261206052951_kindroid_failed_call_credit`, applied atomically with
SHA-256 `7ae438eccd49f096bb35c9e83277f99dbce5723623ace47a37c1eb30f7766de8`.
Its append-only credit table retains both original call admissions. Only a
service-only, owner/admin-checked RPC can credit one proven pre-accept failure
per phone per UTC day. It requires a rejected timeout and decline receipt, zero
settled call usage, completed cleanup, no accepted/session events and an idle
line. Readiness and admission use the same adjusted quota under existing locks.

The RPC credited only the latest failed call; the first remains counted. Exactly
one credit and one audit event were verified, with no monetary adjustment or
history deletion. RLS is enabled, browser access is denied, and even service-role
direct inserts are denied. All 16 focused real PostgreSQL checks passed, including
concurrent replacement admissions; independent review reran the five new credit
checks successfully. Typecheck, lint, docs and hygiene passed.

Backend source `8e52468` also passed control-plane CI `47613743087`, including
the actual PostgreSQL credit suite, and hygiene CI `47613743125`.

## Connected call and silent caller capture — December 6

The next physical call answered at 05:35:07 UTC, reached bridge readiness at
05:35:16, and ended remotely at 05:36:09 with cleanup complete and 62 seconds
settled. The owner heard the introduction but no reply after speaking. They
confirmed using their Mac with FaceTime's microphone unmuted. The runtime
recorded zero conversation turns and no Kindroid errors.

Receiving-Mac diagnostics show 2,299,904 raw, post-exclusion and published audio
frames across 4,492 callbacks, with a peak of only 0.000008 at all three stages.
The caller signal was effectively silent before LiveKit or transcription.
Egress had a nonzero signal, consistent with the audible introduction. Reported
zero input-route process counts are separate from return-tap selection and do
not establish an empty capture process list. Prior calls on the same running
worker had healthy return audio; no general permission failure is established.

An isolated live loopback using the production voice session, current provider
configuration and a synthetic microphone participant passed: greeting received,
real speech transcription reached a synthetic reply adapter, and spoken reply
audio was received (one turn; estimated reply audio latency 2,321 ms). It joined
the bridge after the agent, testing late participant attachment. It made no
phone call or Kindroid conversation mutation and does not prove physical duplex
audio or real Kin response latency.

The owner offered an iPhone retry to help isolate the source. The daily demo
attempt limit is currently exhausted: three admissions less the one audited
pre-accept failure credit equals two counted calls. The connected 62-second call
is not eligible for that credit. No additional quota reset or proof extension
has been performed. Native process selection during active caller speech remains
the next diagnostic if the phone also produces silence.

## iPhone hello-code copy flow — December 6

The owner reported that Open iMessage did not prefill the hello code. Apple's
published Messages URL scheme documents recipient links without message text;
body prefill is therefore best-effort. The page now explicitly presents Copy
hello message before Open iMessage and explains pasting when the composer is
blank. Numeric recipient URLs retain the literal plus sign. Copy feedback
survives polling, resets for a new code/verification, and handles blocked or late
clipboard permission failures without showing stale instructions.

All 363 local checks, typecheck and build passed. An independent review found a
late clipboard rejection race, which was fixed and covered before deployment.
The line was idle before replacing the holder. Railway started at 05:45:35 UTC,
relay generation 9 is active, and health/readiness, isolated guest start/poll/end,
capability isolation and negative Origin/identity checks pass. Chrome confirmed
the deployed copy instructions. No physical message/call was sent by these
checks. The owner's old phone verification expired at 05:43:45 UTC; a new signed
hello is required before the supervised iPhone retry.

## Supervised iPhone retry readiness

The owner requested another test on iPhone. Backend source
`d55822069de30856db10df50cc8cc6906bb1c733` adds a service-only supervised test
permit, independently reviewed before application. Migration
`20261206054224_kindroid_supervised_call_permit` has applied SHA-256
`e8a434ac32fa3962db16a4738abdb299b5d96bcfe6c2cc0a6cc6aeba32c25d1d`.
The permit is exact-project/phone, one use, one per UTC day, and expires after
60 minutes. Issuance requires an owner/admin and current verified guest; admission
still requires current proof, route, funding and the normal 120-second call bound.
Only an over-cap admission consumes it, atomically; normal admissions, readiness
checks and replay do not. It does not reset history, refund used minutes, extend
phone proof, or increase the existing finite sponsored allocation.

All 23 focused actual PostgreSQL checks passed, including seven permit checks;
independent review separately ran six before the final reconnect case was added.
The default backend suite passed 4,064 with 1,455 environment-dependent skips;
typecheck, lint, docs and hygiene passed. Production RLS/ACL and migration ledger
were verified. A fresh exact-phone guest verified at 05:52:29 UTC and expires at 06:22:23 UTC.
One supervised permit was issued at 05:54:11 UTC after checking the line idle.
Backend guest readiness changed from false to true after issuance alone, proving
the daily quota was the disabled-button blocker. The permit expires at 06:54:11
UTC and does not extend guest proof. The three prior admissions and one failed-call
credit were unchanged, and the permit was unconsumed at the readiness check.
Control-plane CI `47614641627` (including actual PostgreSQL) and hygiene
`47614641623` both passed on `d558220`. No Vercel
application rebuild or native worker change was needed.

A read-only native observation script is prepared for the next call, sampling
active audio process identities and capture/publish frame counts and peaks.
It does not record caller audio or conversation content. The bounded 150-second
observation began at 05:54:12 UTC, and the owner was told the line is ready for one
iPhone call. Full duplex acceptance remains pending that physical test.

Direct calls at 05:39:51 and 05:53:03 UTC ended as `webhook_timeout_declined`
without demo-admission records. Quota refusal is consistent with the exhausted
cap and absent permit then, but their exact authorization refusal reason was not
persisted; it is an inference, unlike the observed readiness change above.

## Healthy conversation and realtime transcription — December 6

A subsequent physical call at 05:58:46 UTC answered at 05:58:49, reached bridge
readiness at 05:58:57, and ended remotely with cleanup complete at 05:59:23.
It used 34 seconds and consumed the supervised permit. Native return capture was
healthy: raw peak 0.672407, post/published peak 0.672412 and 954,368 published
frames. No native configuration change occurred between the silent and healthy
calls. The device used is not established by the backend record.

The runtime handled four turns with zero Kindroid errors. Estimated reply audio
latency was 3,863 ms median and 4,312 ms maximum. These are connector estimates,
not acoustic measurements at the caller's device. Existing Kindroid duration
metrics measured the entire response stream (median 2,338 ms), not first-token
latency, and must not be treated as an additive phase breakdown.

The owner asked why latency was high despite streaming. Kindroid requests used
`stream:true` and speech synthesis played arriving audio, but production omitted
`sttStreaming`, explicitly selecting batch transcription. Runtime source
`20156c59c259f70725dabf2127f97acfecc19f3a` adds `VOICE_STT_STREAMING` service
wiring and enables realtime transcription through the existing local Silero VAD,
with OpenAI server turn detection disabled. The flag defaults false for rollback;
production is configured true. Finalized-message safeguards, 1,200 ms minimum
endpointing and the 350 ms pre-send settle delay remain intact. Kindroid still
supplies the conversation; this is not a replacement speech-to-speech model.

All 375 local checks passed (70 proof, 305 runtime), including nine actual
PostgreSQL checks, plus typecheck/build. Live isolated tests used the current
production voice session, actual realtime STT/TTS and a synthetic reply adapter.
Both a single question and two clauses separated by 610 ms yielded exactly one
adapter request containing the expected speech and received audible reply frames.
Estimated reply times were 2,380 ms and 2,148 ms respectively; no real Kindroid
request or phone call was made. These samples validate operation, not a measured
production speedup versus the earlier 2,321 ms synthetic batch sample.

New numeric-only metrics distinguish adapter invocation to first usable Kindroid
response from stream completion. They include any adapter queue wait and are not
raw provider token timing. Independent review checked timing semantics and log
privacy; no conversation content was added to logs.

## Daily call-count limit removed — December 6

The owner explicitly requested removal of the call limit after the exhausted
public attempt quota blocked testing. The two-calls-per-phone-per-day gate was
removed from both readiness and admission by backend source
`a8c8f15dc27933b21469980a894cf7b6d7b0cb8a`, committed and pushed. Migration
`20261206060009_kindroid_remove_daily_call_cap`, applied SHA-256
`8d353897b68dbaccb6b09ce334c869602491fb8e45025da18a02409b4a7bf78b`.
Readiness is true for the existing verified guest despite four retained admissions.
The historical four admissions, one failed-call credit and one consumed supervised
permit remain unchanged; exception issuance privileges are retired. Authentication,
current phone/route proof, exclusive line ownership and funding admission remain.
The financial ledger digest and shared financial-admission function were verified
unchanged. At application, 1,404 funded call seconds remained. The separate
120-second maximum per call and guest expiry still apply.

All 28 focused actual PostgreSQL checks passed, including five new policy tests
independently rerun by the reviewer. They exercise five sequential real incoming
registrations with normal cleanup, plus authorization, funding and concurrent
line guards. The default backend suite passed 4,064 tests with 1,460
environment-dependent skips; typecheck, lint, docs and hygiene passed.

The realtime runtime replaced its holder only after an idle-line check and started
at 06:04:26 UTC. Node 22/24 CI passed. An HTTP smoke during startup received 502;
a repeat after server readiness passed health/readiness, isolated guest
start/poll/end, capability isolation and invalid Origin/identity checks. Production
configuration was read back as `VOICE_STT_STREAMING=true`. No post-change physical
latency improvement is asserted; the owner can now retry without daily-count or
special-permit gates while their current phone proof and funding remain valid.

## Kindroid-only speech, shorter pauses and funded call duration

The owner explicitly requested removal of the two-minute call cutoff, reduced
turn delay without cutting off speech, and speech coming entirely from Kindroid.
Runtime source `1d381a683bce53bfe6459238b809c45cc1f261f1` is committed and pushed.
Test follow-up `b42db2581e60f9865191d75698f30c40c9251f89` adds a clock-advanced
regression that stays active past 125 seconds and ends at the actual funded lease.
Node 22/24 CI passed on both (`47617076823` and `47617351550`).
Every production call now passes an empty greeting; it allocates no greeting TTS
and speaks no scripted introduction. Prepared filler generation and spoken
notices are removed, and provider errors end the output stream silently. Only
actual Kindroid reply content is spoken. Explicit diagnostic speech is restricted
to the isolated test harness; it is not used by the production call path.

The demo no longer has a connector `maxSeconds` limit or hardcoded 120-second
clamp. It follows the backend's finite authorization expiry, relay resource
expiry and actual signed media tokens. Demo calls no longer use the display
balance, which excludes minutes already reserved for the active call: doing so
could reject fully funded calls or cut a reserved five-minute call to two minutes.
Periodic backend authorization instead checks the owned funding reservation.
Normal customer allowance and configured-duration checks remain unchanged.

The turn-ending setting selected for production is 1,200 ms endpointing plus a
100 ms settle period, reduced from 1,200 + 350 ms. A new pending-only cancellation
guard aborts an unsent turn immediately when speech resumes, rather than waiting
for the SDK's playback interruption threshold. It does not cancel an already
sent request or mark unfinished text as sent. The next finalized turn recombines
unsent segments once; dispatched work retains the existing reconciliation path.

Live isolated tests use the actual production voice session, realtime STT and
TTS with a synthetic reply adapter. No physical phone call or Kindroid mutation
is made by these tests. The selected setting passed all five cases: 610 ms and
900 ms pauses, plus three 1,200 ms pause runs. Each produced one request containing
both clauses and one spoken response, with no audible introduction. Idle output
PCM had a peak of 2 on the signed 16-bit scale, i.e. near-silence. Estimated
post-speech synthetic reply times ranged from 1,781 to 2,212 ms; these are not
physical Kindroid-call latency measurements or a guaranteed speedup.

More aggressive settings were rejected based on observed split turns:
900/100 ms split a 610 ms pause twice; 1,100/100 split a 900 ms pause;
1,200/0 and 1,200/50 split a 1,200 ms pause. The baseline 1,200/350 preserved the
1,200 ms pause. Fixed silence detection cannot distinguish all longer hesitations
from completed turns, so the evidence is limited to the tested speech samples.
The 100 ms settle setting is the fastest tested combination that preserved every
selected pause case, not a universal guarantee against interruption.

All 396 checks passed (70 proof plus 326 runtime), including nine actual
PostgreSQL checks, typecheck and build. New regressions cover silent startup,
no generated filler/errors, pending-only cancellation, exactly-once recombination,
leases beyond 120 seconds, and valid funding with zero unreserved display balance.
Independent review found no remaining blocker. Defaults retain 1,200/350 for
rollback; production rollout explicitly selects `VOICE_ENDPOINT_DELAY_MS=1200`
and `VOICE_TURN_SETTLE_MS=100`, with realtime transcription enabled.

## Funded reservation policy deployment

Backend source `482aedde1a3e80a8c3c205cdef6e840e9e44c857` removes both the
120-second demo authorization clamp and the separate fixed 300-second sponsored
reservation cutoff. The following reviewed migrations were applied atomically:

- `20261206060939_kindroid_use_funded_call_deadline`, SHA-256
  `1910b81a7895baf0ab4d6150cc9731b0ff8058789f4201836807f646913de570`.
- `20261206061538_kindroid_sponsored_reservation_deadline`, SHA-256
  `7808acd67260a39571477293f38176d16d224ecdc12a4e50eadb48ffa6be6771`.

Only inbound audio for the fixed enabled sponsored Kin demo with a current
matching verified phone and connector receives the longer reservation. The
reservation uses existing usable funded seconds, guest/allocation/credit expiry
and the normal two-hour media ceiling. Ordinary projects retain their existing
300-second helper. Existing ledger-backed reserve/debit, daily funding and line
ownership checks remain, and no admitted call is silently extended. The receiving
Mac parses and supervises the actual `shared_usage_expires_at` deadline; no separate
120/300-second inbound timer was found.

The actual PostgreSQL suite passed 40 checks, including two independently rerun
six-case groups. Evidence includes an actual 600-second reservation propagated
through authorization/resource fields, replay without duplicate debit, exact
60-second remaining funding, staggered credit expiries yielding a 200-second
reservation, unauthorized/expired funding refusal, unchanged ordinary projects,
and one winner for concurrent incoming calls. The default backend suite passed
4,064 tests with 1,472 environment-dependent skips; typecheck, lint, docs and
hygiene passed. Production checks found zero active calls at application and
1,367 existing funded seconds. The financial ledger and reserve helper were
unchanged; reversing only the new admission expression reproduced the exact
prior function body. No funds, subscriptions, native settings or Vercel
application deployment were added.

The prior guest expired at 06:22:23 UTC and correctly returned no authorization.
The next physical test requires a fresh hello. This is an expiry of phone proof,
not a replacement two- or five-minute call cap.

Runtime rollout `03d3dec7-5554-4b56-9bea-68f948d8a714` started at 06:23:32 UTC
after a fresh idle-line check, and is SUCCESS. Relay generation 11 is active;
health/readiness, isolated hello-code start/poll/end, capability isolation and
negative Origin/identity checks pass. Production HTML no longer advertises a
two-minute limit. Configuration readback confirms realtime transcription with
1200 ms endpointing and 100 ms settle. No new physical phone call was made by
these post-deployment checks; the measured pause matrix is isolated live audio.

## Backend and finite allocation

The Chert backend is source `56b8ab4eee7d32e5fb8a3b54dbe449981daa3421`, combining
the guest demo with the independently deployed owner CLI messaging change. The
initial demo deployment passed its public smoke checks, then a concurrent release
replaced its routes. The connector's actual-client preflight caught the resulting
404 before its old runtime was stopped. The combined release preserves the peer
release's four executable files byte-for-byte.

- Backend deployment: `dpl_EpEiUMZzpWf7c3S2DffonQqhz4gk` at https://app.chert.dev.
- Additive migration: `20261206044334_kindroid_guest_demo`, SHA-256
  `d0f6b96a1b2a6c0677a7e69f0e67ca41e67c0c811f6505be8df0368a34aa1c7b`.
- All four new tables enforce RLS and deny browser table/function privileges;
  existing shared ingress and relay behavior was preserved.
- A separate company-sponsored allocation supplies 1,500 call seconds and 100
  outgoing messages with a seven-day expiry. It is fixed and nonrenewing: no
  subscription, repeat trial or other customer's credits were used.
- Per verified phone: 20 demo replies per day; the daily call-count cap has been
  removed. Calls follow their actual funded reservation and current phone proof,
  with no fixed two- or five-minute demo cutoff. Guest authorization is rechecked
  during calls.
- Database `facetime_kindroid_demos.enabled=false` revokes guest work;
  `calls_enabled=false` pauses demo calling. Environment creation flags alone do
  not revoke existing sessions.
- Backend validation: 4,064 default tests passed, 1,442 environment-dependent
  skips; 53 isolated PostgreSQL compatibility checks on the guest release and
  final guest PostgreSQL rerun 10/10. Typecheck, lint, build and hygiene passed.

## Live validation and remaining limits

Railway reports SUCCESS. The real compiled client received valid HTTP 200 identity,
fixed-line and allowance responses from the public Chert host. Startup logs showed
server_started and relay_active at connection generation 1, with no demo startup
failure. Health/readiness returned HTTP 200. The previous holder was stopped.

Production HTTP checks passed for the unified page, guest creation without a
Chert login, stable hello phrase/line after polling, no call before verification,
session end, and no capability leakage. Foreign Origin rejects 403; arbitrary
session/phone input rejects 400. Chrome exercised real guest start/check/end,
observed the correct iMessage link and disabled Call Kin before verification,
and checked the 390-pixel mobile layout with no JavaScript errors. No physical
message or call was sent by these checks. The owner subsequently reported no response to the hello text. The exact hello
was confirmed Delivered in Messages and received by the authoritative Mac as an
inbound iMessage from a phone identity. No guest proof was created. The confirmed routing conflict and targeted recovery are recorded above.
The subsequent physical text reply succeeded; the next call connected and played
its introduction, but caller speech did not reach transcription.

The backend passed 15 guest and ten existing-onboarding public-host smokes after
the combined promotion. The root client's separate preflight then exposed the
raw line endpoint's missing video entitlement projection. A narrowly scoped demo
client fix accepts that documented raw capability shape while forcing video
disabled; the normal customer parser is unchanged. A regression test and the full
350-check run passed before the final runtime was deployed.

The demo uses the owner's shared test Kin, so visitors affect that conversation.
Kindroid's documented API does not supply an OAuth identity or verified email
handoff. This guest demo therefore uses proof of phone possession and does not
create a visitor Chert account. Personal-Kin setup still uses the existing Chert
sign-in/private-App flow; its replacement with independent email/phone onboarding
is not implemented in this release. Absence of Kindroid OAuth does not itself
require Chert sign-in.

Production voice remains OpenAI; the supplied ElevenLabs key lacks the required
`text_to_speech` permission. Tavus video remains Coming soon. Physical hello verification and iMessage chat were confirmed after recovery.
Duplex FaceTime quality/latency still require the owner's successful retry; API
and automated checks do not substitute for that test.

# Historical browser demo and hello-code messaging release — December 5–6, 2026

The owner authorized the simpler connector and explicitly selected the existing
test Kin's shared conversation for the public demo. Setup, messaging and the demo
are enabled; physical iPhone acceptance is still pending and calls remain off.

- Runtime source: `89eb3096a63d71fe4c78b085ceae77944ab7ca4c`, committed and pushed.
- Setup: https://connector-production-e16ff86e.up.railway.app/
- Shared demo: https://connector-production-e16ff86e.up.railway.app/demo
- Railway deployment: `cf41755f-be8b-4bd5-99bf-8a58196eb673`, SUCCESS and running.
- Configuration: `SETUP_ENABLED=true`, `MESSAGING_ENABLED=true`,
  `DEMO_ENABLED=true`, `CALLS_ENABLED=false`, `OUTBOUND_ENABLED=false`, empty
  `PILOT_PROJECT_IDS`. The fixed demo credentials are server-side only.
- Explicit migration advanced PostgreSQL to schema 2 after stopping the previous
  holder. Health/readiness returned HTTP 200. A schema-1 binary is not a valid
  rollback: disable the new feature flags on this binary or plan a reviewed
  database recovery. Existing records are retained.
- All 257 local checks passed: 70 proof tests and 187 Vitest tests, including nine
  isolated real PostgreSQL tests, with no skips. Syntax, typecheck and build passed.
  GitHub Node 22/24 CI passed on the deployed source (run `47604798077`).
- Production HTTP checks verified the setup/demo pages, shared-conversation
  disclosure, demo availability and video “Coming soon”. Anonymous app requests
  reject 401; missing-CSRF setup and missing-Origin demo requests reject 403;
  malformed same-origin demo input rejects 400 without a provider send.
- Chrome exercised one real demo message and observed streamed partial text then
  a complete friendly greeting from the selected Kin. The page reported that the
  conversation is shared. This used the owner's expressly authorized shared chat.
- Chrome verified Connect Chert through the production “Get my hello code” form,
  with no phone-number input. No line was allocated, grant approved, hello text
  sent or call placed. A saved-account return-target defect found during this
  check is addressed in the Chert dependency receipt below.
- Stock voice choices and authenticated previews are implemented. Production uses
  OpenAI Coral/Ash/Alloy. The supplied ElevenLabs key failed the live probe with
  missing `text_to_speech` permission, so it is not configured as production's
  provider. ElevenLabs PCM streaming and George/Sarah/Daniel choices are covered
  by automated tests; real ElevenLabs synthesis is not claimed.

## Chert hello/message dependency

The reviewed additive migration was applied as `20261206034649` with SHA-256
`22b4739379fab5775b0fc56c11ea32fecd5074f565b8ae68ebb697e2c6fb7235`.
The new tables have RLS and no browser table/function privileges. Existing ingress
behavior was preserved; historical messages were not backfilled into the new
eligibility window. Hello verification and scoped messaging are enabled, with
outbound disabled and the calling owner allowlist empty. Normal account and line
eligibility still apply.

Initial source `39160e11ea0f0b950e9325ef137e8f9674ae48e4` was deployed as
`dpl_B552y2RGjHhuS2hQRhnw55s7dheb` to https://app.chert.dev. Its ten production
HTTP checks passed, including unauthenticated/scoped-message rejection. Local
validation passed 4,048 default tests and 45 isolated PostgreSQL compatibility
tests, plus focused checks, typecheck, lint, build, docs and hygiene. The default
suite includes environment-dependent skips; the dedicated database run passed.
No real grant, binding, callback or message receipt was created by these smokes.
The final live Chert deployment is `dpl_GRLCbmjTaFd6BNqjmqdL3ZRV5Er5` at
https://app.chert.dev, source `b48205eab9bf58fa77586fac7a380738a3773bac`.
All ten public-host smoke checks passed after promotion. The sign-in fix preserves strictly validated
Kindroid approval destinations during session removal and account switching;
unsafe destinations remain rejected. Its full local suite passed 4,052 tests
with 1,432 environment-dependent skips; 97 focused checks, an independent
72-test review, typecheck, lint, build, docs and hygiene passed. The Chert
repository's `control-plane/docs/KINDROID_PILOT_RELEASE.md` records the final
dependency deployment. Chrome reloaded the final hello form and verified that
`/auth?next=<validated Kindroid approval>` returned the already signed-in account
to that exact approval form. Actual cross-tab session loss was covered by the
deterministic regressions, not reproduced by signing the owner out in production.

## Limits of this release

This historical release retained Chert sign-in because Kindroid does not document
a verified-email handoff. That was an implementation choice, not an inherent
requirement; the current guest demo above removes it without trusting a claimed
Kindroid email. Customer private-App pairing also remains. Tavus
video is visibly “Coming soon”. Physical hello-code onboarding, real end-to-end
iMessage delivery, FaceTime audio quality/latency, and ElevenLabs synthesis with
a permitted key remain unverified. No App Library approval or released calling
service is claimed. See [the implementation notes](simple-connector.md).

# Historical setup release — December 5, 2026

The owner explicitly authorized production setup after deferring the physical phone
pilot. Setup and Kin pairing are now available independently of calling. Calls
remain disabled pending phone acceptance; pairing does not activate line routing.

- Runtime commit: `4bf545328fe2ff99a75198d175154eb4672b9697`, committed and pushed.
- URL: https://connector-production-e16ff86e.up.railway.app/
- Railway deployment: `9cc4a303-d826-4304-8f67-3fb099a5ff63`, SUCCESS and running.
- Configuration: `SETUP_ENABLED=true`, `CALLS_ENABLED=false`,
  `OUTBOUND_ENABLED=false`, empty `PILOT_PROJECT_IDS`.
- Previous holder stopped before replacement. Explicit schema migration completed;
  schema remains version 1. Health and readiness both returned HTTP 200.
- Full check passed: 70 proof tests plus 100 Vitest tests, including six real
  PostgreSQL tests, with no skips; syntax, typecheck and build passed. GitHub
  Node 22/24 CI passed. Independent review found no setup-release blocker.
- Production HTTP checks verified the enabled setup form, removal of the paused
  setup banner, no FaceTime call link, anonymous app registration/callback HTTP
  401, missing-CSRF setup HTTP 403, and a valid setup session reaching Chert login.
- Chrome verified Connect Chert → Continue with Chert → the signed-in Chert
  project/line and phone setup form. No grant was approved, line activated, or
  call placed. Actual Kin pairing and disconnect were exercised in the automated
  service tests; a physical phone or complete live pairing test is not claimed.

## Released Chert dependency

- Application commit: `f981bd164b293a57ad842d59ab7a58b5056f14e4`.
- Vercel deployment: `dpl_BnqXehntCD3RR2SCupJunKGeRrsR`, promoted to
  https://app.chert.dev after verifying the previous production deployment had
  not changed. Both newer production camera-proof fixes were preserved.
- Setup/signup enabled; outbound disabled; calling owner allowlist empty. Normal
  verified-owner, account, project, phone and allowance checks remain enforced.
  Enrollment, activation, adoption and callback opt-in remain pilot-gated.
- All eight production endpoint smoke checks passed. Broad local suite: 4,041
  passed, 1,425 environment-dependent skips; isolated PostgreSQL compatibility:
  31 passed. Typecheck, lint, production build, docs and hygiene passed.
- No additional database migration, firewall, billing or subscription change.
  Detailed backend evidence is in `control-plane/docs/KINDROID_PILOT_RELEASE.md`
  in the Chert repository. Historical receipts below describe the earlier state.

# Historical paused preview — December 5, 2026

The owner deferred the live pilot. This is a deployed preview, not a released
calling service. New setup is visibly paused; inbound and outbound calls are off.

## Connector

- Runtime commit: `0aa9aa2bfde6cf689875fa0588b2b96005a76a29`.
- Branch: `codex/kindroid-runtime-proof`; [draft PR2](https://github.com/cherthq/kindroid-connector/pull/2).
- URL: https://connector-production-e16ff86e.up.railway.app/
- Railway project: `94f2cd4a-2a55-453b-b91b-a94135284d10`.
- Service: `9b0e0321-df96-409e-99c5-bb36d74ba95e`.
- Deployment: `5d178b6c-902e-40d0-bf9b-bd8889aaca8f`.
- Database schema version 1 explicitly applied by the pre-deploy migration command.
  The service runs as one holder with an exclusive database lease.
- Configuration: `CALLS_ENABLED=false`, `OUTBOUND_ENABLED=false`, empty project allowlist.
- Verified readiness/health HTTP 200, paused page visible in Chrome, no setup form,
  original preview/logo bytes unchanged, preview 894×644. Anonymous app registration
  and callback requests reject 401; unauthenticated setup POST rejects 403.
- GitHub Node 22/24 CI passed on the runtime commit. There are 149 automated checks,
  including six real PostgreSQL tests. Production dependency audit reports zero known
  vulnerabilities. Native VAD prewarm and shutdown passed.

The first deployment lacked the intended platform migration/readiness settings.
Those settings were explicitly configured on the service. During replacement, the
exclusive lease correctly rejected an overlapping holder; the old deployment was
stopped before the final deployment. Runtime logs contain fixed diagnostic codes
without credentials. Future releases must drain/stop the old holder first.

## Chert dependency

- [Draft PR900](https://github.com/cherthq/facetime/pull/900).
- Staged application commit: `62fa82f2fee574c2f1809279aad711c7fc9026ae`.
- Staged deployment: `dpl_FkLQz1sYwKXWZRTSWPZQff8Qtmr8`, READY, no assigned aliases.
- Staged URL: https://chert-facetime-control-plane-fnw3p9627-chert-technologies.vercel.app
- Production remains `b78a3afe9e26fd5534a426afce4c16d04cec5914`; no promotion.
- Only the two reviewed additive migrations were applied, with ledger versions
  `20261205183208` and `20261205183214`. All four new tables have RLS enabled;
  browser roles lack table/function access. Existing compatibility function/view
  hashes were verified unchanged through preserved predecessor functions.
- Kindroid account allowlist remains empty and outbound flag 0. No grant, connector
  enrollment, callback, or phone call was created.
- The existing WAF blocks direct staged-host requests. Those HTTP checks are blocked,
  not passed; no firewall protection was changed. See the Chert repository's
  `control-plane/docs/KINDROID_PILOT_RELEASE.md` for detailed evidence.

## Open acceptance gates

Physical iPhone calls, audible end-to-end latency and repeatability, normal Kin
chat across calls, actual requested/proactive callbacks, native voice listening and
credit use, and real iMessage unfurl remain pending. Live media loopback results,
including earlier clipped TTS runs, are recorded in [the acceptance runbook](callable-deployment.md).
No App Library approval or production calling readiness is claimed.
