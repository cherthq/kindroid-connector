# Simpler onboarding, messaging and shared demo

## What the first version supports

The landing page offers a hosted “Chat with Gary's Kin” demo and setup for a
customer's own Kin. Setup retains verified Chert sign-in, selects an eligible
shared line, and asks the person to text `hello <one-time code>` to that line.
Signed iMessage ingress proves the sending phone; typing a phone number is no
longer required. The person then pairs the private Kindroid app. Texts from the
verified phone go to that Kin's usual chat; replies return to that same phone.
An authenticated dashboard offers stock call voices and marks Tavus video
“Coming soon”. Physical FaceTime acceptance remains a separate gate.

Kindroid's published API and Apps contract do not document an identity-provider
handoff or a signed verified-email assertion. We therefore cannot inherit email
verification or silently link an existing Chert account from a claimed Kindroid
email. This does **not** make a separate Chert sign-in inherently necessary:
signed iMessage phone verification can establish a scoped guest identity. The
current customer-Kin implementation still uses verified Chert signup/sign-in
because its grants, project ownership and trial allocation require it. An inline
phone-backed guest flow, or inline email verification and account linking, is a
separate implementation rather than a Kindroid SSO capability. No additional
trial account is created to evade eligibility limits.
See [Kindroid API documentation](https://kindroid.ai/v2/docs/api-documentation/)
and the [official Apps coding guide](https://downloads.kinusercontent.com/workshop/GUIDE.md).

The unified public demo page and phone transport are deployed. Phone-backed guests use an owner-sponsored project
and a verified phone route without creating customer accounts or asking visitors
to sign in to Chert. “Continue with Chert” remains only in the private customer
account path. See [the guest identity and phone design](phone-guest-design.md) for
the boundary and remaining acceptance work. The applied sponsorship provides
1,500 call seconds and 100 outbound messages for seven days with no renewal; it
uses a separate company allocation. No live phone acceptance is claimed by this
note; see [the deployment receipt](deployment-receipt.md) for live setup evidence.

## Credentials and providers

Customer account keys remain in Kindroid service-token storage. Signed Apps turns
carry customer iMessage and call text. The explicitly authorized public demo is
different: its server holds the owner's key, pinned to the selected test Kin. The
public API exposes neither the key nor a history/account endpoint. The demo warns
that messages enter one shared Kin conversation and may influence later replies.

`ELEVENLABS_API_KEY` selects ElevenLabs streaming PCM with George, Sarah or Daniel;
`ELEVENLABS_MODEL` defaults to `eleven_flash_v2_5`. Without that key, existing OpenAI
speech remains available with Coral, Ash or Alloy. There is no provider switch
mid-reply. Voice previews use fixed text, the selected provider and a bounded cache.
The supplied ElevenLabs key initially returned `401 missing_permissions` for
`text_to_speech`; real ElevenLabs acceptance requires that permission. Do not
configure an unusable key as the production default.

## Runtime configuration

- `SETUP_ENABLED=true` opens onboarding.
- `MESSAGING_ENABLED=true` enables polling only for paired, verified-owner grants.
- `DEMO_ENABLED=true`, `DEMO_BINDING_ID`, `KINDROID_DEMO_API_KEY` and
  `KINDROID_DEMO_KIN_ID` configure the fixed public demo.
- `CALLS_ENABLED=false` and `OUTBOUND_ENABLED=false` keep customer calls off
  independently. Customer calls also require explicit `PILOT_PROJECT_IDS`; setup
  never activates routing.
- `DEMO_PHONE_ENABLED=true` enables the separate sponsored phone-demo runtime
  when the fixed demo configuration and backend are ready. It defaults to false;
  this does not enable customer calls or proactive outbound calls. Chert requires
  `CHERT_KINDROID_DEMO_ENABLED=1` and its fixed sponsored project configuration.
- Chert's `CHERT_KINDROID_HELLO_ENABLED=1` and
  `CHERT_KINDROID_MESSAGES_ENABLED=1` require the reviewed hello/messages migration.
  Ordinary account, line, allowance and trial rules still apply.

Runtime schema version 2 adds durable message jobs and the atomic call/message
ownership boundary. Stop the single holder, run `npm run db:migrate`, then start
version 2; the migration refuses to overlap a running holder. Existing records
are preserved. A prior version-1 binary cannot run against version 2 without a
reviewed rollback, so disable feature flags on the current binary for rollback.

## Delivery and recovery

Each inbound receipt creates one durable job and one stable Kindroid turn ID.
Replies are sealed until delivery; the inbox cursor advances only after Chert
reports `sent`. Lost responses retry only the same Chert idempotency key. Pending
or dispatching delivery does not advance the cursor. Unknown delivery pauses for
operator review. Calls and text turns atomically compete for the same binding;
no text turn runs concurrently with a call. Disconnect stops work and revokes the
grant. The provider and backend still determine actual iMessage availability.

A failed/uncertain reply, a reply longer than 4,000 characters, or unknown delivery
holds the job and displays a messaging pause. Do not delete the job or generate a
new request ID to “retry”. Review the Kin chat and Chert delivery receipt first.
The existing `turn:reconcile -- --binding ... --turn ... --history-reviewed` tool
can release an expired uncertain turn without resending it; it does not establish
physical message delivery or advance a held message job. Use `npm run message:reconcile -- --binding UUID --message UUID --action skip
--history-reviewed --delivery-reviewed` after inspecting both systems to skip a
held job without resending. To confirm actual delivery, use `--action
confirm-delivered` with its known receipt (`--outbound-id UUID` if the job does
not yet contain it). The connector must be stopped; the tool acquires the
exclusive database lease, validates the terminal turn and current binding, and
atomically records the resolution and advances the cursor. It never sends a message. This version does not silently
truncate or split a long answer into multiple billable messages.

The public demo has one active request and durable limits of 6/minute and 60/day
shared across browser chat, iMessage and FaceTime conversation turns,
and a conservative 3/minute shared bucket when a trusted peer identifier is not
provided. Closing a browser detaches rendering while the upstream reply settles;
shutdown or an ambiguous upstream failure never causes an automatic resend.

## Evidence and remaining acceptance

The actual owner-authorized fixed-Kin demo returned one synthetic reply in 2,251 ms
(first phrase 2,247 ms) with a real PostgreSQL journal and zero call records. This
is one text-generation measurement, not a phone-latency benchmark. Automated
checks cover streamed browser rendering, encrypted recovery, call/message races,
shortcode expiry/claiming, inbox cursors, replay, and scoped send authorization.

Production receipts record exact deployed revisions and smoke checks. Physical
hello-message onboarding, end-to-end iMessage delivery, audible FaceTime quality,
and actual ElevenLabs synthesis with a permitted key remain separate acceptance
checks; do not describe their unit/database simulations as physical-device proof.
