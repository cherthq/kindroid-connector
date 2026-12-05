# Paused preview deployment — December 5, 2026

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
