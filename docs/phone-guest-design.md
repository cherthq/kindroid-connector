# Phone-backed demo identity and account linking

Implementation reviewed December 5, 2026 (Eastern). The runtime and guest
backend are deployed; live HTTP and browser setup checks pass. This document does not establish physical-device acceptance.

## What Kindroid can establish

The supported [external API](https://kindroid.ai/v2/docs/api-documentation/)
authenticates with an account API key. It documents conversation operations, not
an OAuth/OIDC login, a verified-email lookup, or a signed identity assertion for
another service. The [Apps coding guide](https://downloads.kinusercontent.com/workshop/GUIDE.md)
documents attached Kin IDs/names, app permissions, service tokens and signed
application delivery. It does not document a transferable verified user email.
This is an assessment of the published supported interfaces, not a claim about
Kindroid's internal authentication system or future partnerships.

We cannot create a verified Chert email identity or merge an existing account by
trusting text from an app, a Kin name, a copied user ID, or a caller-provided email.
The person may use the same email on both services after Chert independently
verifies it. Linking an existing account needs that account's authenticated
session or a valid email verification flow. No extra identity confirmation is
needed merely to use the owner's public demo after phone possession is proved.

## Minimal public demo flow

One page presents the shared-Kin disclosure, an iMessage button, and a Call Kin
button. A short-lived browser session receives a random one-use hello phrase;
the private session capability stays separate from that phrase. Sending the
phrase to the configured demo line proves the phone through authenticated
iMessage ingress. A verified return-message receipt completes the phone proof. The hello phrase is
retained encrypted so polling keeps the instructions visible. An End demo session
control revokes only the current browser guest and removes its local capability.
Only then can the session expose an enabled FaceTime Audio link and admit calls
from that current verified phone identity.

The guest has no Chert project membership, customer API key, owner grant, or
fabricated email account. A separately approved owner-funded project pays for the
demo. Guest credentials authorize only that guest's route, session status and
message interaction with the configured shared test Kin. They cannot select a
different project, line, Kin, recipient or outbound call destination. The Call
Kin link starts an inbound FaceTime Audio call from the visitor's device;
proactive or arbitrary outbound calls remain separate capabilities.

The runtime enforces one shared Kin turn at a time and a durable aggregate
provider budget of 6 turns/minute and 60 turns/day across browser chat, iMessage
and calls. Backend per-phone limits persist across guest reconnects. Ambiguous
sends retain tombstones; outbound echoes, hello phrases and historical catch-up
messages do not enter the Kin. The page discloses that visitors contribute to one
shared Kin conversation.

`DEMO_PHONE_ENABLED=true` enables the separate phone-demo runtime; it defaults
to false and requires the fixed demo configuration. Customer call controls remain
independent. Chert also requires its demo flag and configured sponsored project,
line and connector. A reviewed sponsorship has been applied: a separate
company project with 1,500 call seconds and 100 outbound messages, expiring after
seven days with no renewal. It uses existing allowance accounting and creates
neither a trial nor a paid subscription.

Demo calls have no fixed daily-count, two-minute or five-minute connector cutoff.
Their actual reservation is bounded by existing sponsored funding, current phone
proof, allocation expiry and the normal media lease ceiling. The connector checks
that owned reservation rather than the display balance, which excludes reserved
minutes. Other projects retain their existing duration policy. Production speech
contains only Kindroid replies: no scripted greeting, filler, notices or errors.
Realtime transcription retains local VAD; the selected turn-ending budget is
1,200 ms plus 100 ms, with pending-only cancellation when speech resumes.

The backend authoritative kill switch is the sponsored configuration row
`facetime_kindroid_demos.enabled=false`; it invalidates guest authorization for
messages and calls. `calls_enabled=false` stops call admission alone. The
`CHERT_KINDROID_DEMO_ENABLED` environment flag gates new sessions and hello
proof ingestion; turning it off alone does not revoke existing guests. Revoking
a session queues cleanup only for that session's admitted calls. Runtime active
call checks terminate a call when guest authorization is lost.

Reconnecting the same phone may replace only its own inactive demo route. Refuse
an active call or a route belonging to another project. Expiry and disconnect
remove only the guest's own route and capability; they must not revoke the
owner's connector or another guest. A stale capability cannot resume after a
new guest session or allocation takes ownership.

## Customer-owned Kins

The existing customer setup still requires verified Chert login, project
membership and line eligibility. Removing that screen is feasible, but requires
a new scoped phone-backed principal and explicit funding/entitlement policy, or
an inline verified-email flow. It is not achieved by renaming a button or bypassing
the existing grant checks. Customer Kindroid keys remain in Kindroid's approved
service-token storage; the owner's explicitly authorized shared demo key remains
an exception pinned to the demo Kin. No account or trial allowance is silently
duplicated. A future Kindroid-supported identity assertion could simplify account
linking, but is not assumed here.

## Evidence required before showing working phone actions

The shipped browser demo and media loopbacks establish text generation and parts
of the audio pipeline. They do not establish a funded guest line, live guest
routing, an actual iMessage reply, or FaceTime Audio at the handset. Phone release
requires the configured sponsored allocation, live connector/media holder,
current verified guest route and appropriate runtime controls. Customer call
controls must not be broadened merely to enable the public demo.

Tests must cover two phones racing for one hello code, duplicate provider events,
cross-session capability use, stale routes, exact caller identity, concurrent
message/call admission, per-phone caps across reconnects, unknown delivery, and
cleanup after expiry. Physical acceptance then verifies the hello and reply on
an iPhone, Call Kin opening FaceTime Audio, audible substantive responses,
interruption, hangup and cleanup. Report measured results separately from mocked
or database checks.

## Automated implementation evidence

The December 6 runtime check passed 396 tests (70 proof and 326 runtime), with no
skips, including nine real PostgreSQL checks; type checking, build and syntax
checks passed. Independent focused cases cover delayed cancellation, admission
during shutdown, message/call replay conflicts, foreign enrollment scope, guest
capability isolation, expired queued receipts, delivery uncertainty and reply
content erasure. These are automated evidence, not live handset results. Backend
release checks and the actual deployment receipt are recorded separately.
