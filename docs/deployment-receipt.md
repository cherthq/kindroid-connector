# Production setup enabled — December 5, 2026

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
