# Unified guest phone demo release — December 5–6, 2026

The owner explicitly requested the existing test Kin's shared conversation over
iMessage and FaceTime Audio, without a Chert sign-in for visitors. The root page
now combines phone onboarding, inline browser chat and expandable personal-Kin
setup. `/demo` redirects to `/#demo`.

- Runtime source: `d387f891701da5af9b9b8e8e9730d357ba016279`, pushed; Node 22/24 CI
  passed (run `47612284081`).
- Production: https://connector-production-e16ff86e.up.railway.app/
- Railway deployment: `53ee3044-0fc8-4f74-85cb-fd68cce1a413`.
- Flags: setup, messaging, shared demo and `DEMO_PHONE_ENABLED=true`. General
  customer `CALLS_ENABLED=false`, `OUTBOUND_ENABLED=false`, empty pilot allowlist.
- The previous holder was stopped before replacement; PostgreSQL remains schema 2.
- All 358 local checks passed without skips: 70 proof tests and 288 Vitest tests,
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
- Per verified phone: 20 demo replies and two demo calls per day; maximum call
  duration 120 seconds. Guest authorization is rechecked during calls.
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
The subsequent physical text reply succeeded; audible calling is still pending.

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
Audible FaceTime quality/latency still require the owner's successful retry; API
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
