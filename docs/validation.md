# Proof validation and release gates

This repository starts with a private runtime proof. Passing automated tests does
not establish that Kindroid Apps can stream phrases promptly, that native voice
works, or that a physical FaceTime call succeeds. The proof receiver is not a
production calling service.

## Automated checks

Run `npm run check` before each verified milestone. For the receiver and journal
alone, run `node --test tests/proof*.test.mjs`.
The proof tests should establish authentication, request expiry, binding and Kin
isolation, replay handling, ordered phrase handling, terminal states, durable
recovery, and secret-free responses. Test unexpected responses, timeouts and lost
acknowledgments without automatically resending a possibly delivered Kin turn.

Use a local HTTP fake app to exercise receiver-to-app delivery and authenticated
app-to-receiver callbacks. A fake app must never be reported as the real Kindroid
runtime. Store tests must close and reopen the journal and inspect the disk for
plaintext sensitive fields. Temporary directories and listeners must be cleaned
up after each test. The receiver persists prompt and event digests and counts,
not conversation text. Native proof audio is sealed and only temporarily
retrievable by the operator; it is never exposed in status responses.

Initial independent proof check: all 32 receiver/journal/CLI tests passed locally.
That includes the local HTTP fake-app round trip, concurrent claims, replay and
conflict handling, stale callbacks, native-audio access, cumulative reply limits,
uncertain dispatch, encryption authentication, and exclusive store ownership.
CLI checks also cover private file permissions, non-overwriting setup/bundles,
absence of generated secrets from the app bundle, scoped manifest permissions,
explicit reconciliation before cancellation, loopback startup and clean shutdown.
The pairing-screen check verifies user-triggered action dispatch, duplicate-click
suppression and accepting action responses only from its parent window. This is a
local script test, not a validation of the real Kindroid panel bridge or layout.
The checks include a 4,000,000-byte audio upload and retaining only the latest
experiment's audio. Fake MP3 fixtures test transport/access rules, not decoding or
audible quality.
The [2026-12-05 live runtime proof](runtime-proof-results.md) now records successful
real-app pairing, two completed main-chat phrase-return turns, and a completed
native MP3 generation/return turn with full decoding. The regular Kin chat UI
showed all three synthetic prompts and their replies once; a follow-up recalled
an earlier detail. Repeating the initial operator request with its original
idempotency key returned the existing turn without duplicating the chat exchange.
This did not replay the app webhook. `npm run check` was rerun and passed all 61
automated tests, with zero failures or skips. Native listening and credit use,
controlled streaming timing, live app-webhook replay, and physical-device
scenarios remain pending. Receiver callback timings are not audible FaceTime
latency.

The live session ended with all three turns complete, successful receiver
revocation, and rejection of a new operator turn with `pairing_revoked`. The
private receiver and temporary tunnel were stopped and encrypted state preserved.
This verifies receiver-side cleanup, not app removal or signed-webhook replay
after revocation; see the linked evidence record for those boundaries.

Before extending this proof to calling, add race tests for duplicate actions,
concurrent workers, process restarts around dispatch, opt-out immediately before
dial, and ambiguous dial results. The required invariant is at most one dial
attempt per accepted request, no automatic redial, and eventual cleanup of every
created room. Reuse durable idempotency keys across restarts and rollback.

## Participating subscriber setup

These steps require a participating Kindroid subscriber. Never send the account's
Kindroid key to the connector or paste it into a support chat.

1. Install the private calling app in that subscriber's Kindroid account using
   the current Kindroid Apps setup flow. On an iPhone use Safari.
2. Select one Kin and approve only the documented app permissions. Store the
   Kindroid API key in Kindroid's service-token field scoped to `api.kindroid.ai`.
   Explain that this key has account-wide power.
3. Configure the app's Chert credential and the proof receiver's trusted signing
   key through the documented app setup. Do not commit filled configuration.
4. Register the app webhook and the chosen Kin using the proof's authenticated
   registration flow. Use an HTTPS receiver accessible to that app and a dedicated
   test binding. Do not reuse a production connector's line or grant.
5. Submit one harmless, recognizable test sentence. Confirm it appears exactly
   once in the chosen Kin's ordinary chat and that the authenticated reply reaches
   the receiver. Confirm another Kin and another binding cannot receive it.
6. Repeat with an idle app, then with a deliberately interrupted return path.
   Inspect the stored operation state before any retry. An uncertain send must
   remain uncertain until reconciled; a timeout alone does not prove failure.
   Check the actual Kin chat and confirm app processing has stopped before
   explicitly cancelling an uncertain operation to allow a new experiment.
   Cancellation cannot undo a message already sent to Kindroid. Never
   automatically resend the old utterance, including after expiry or restart.
7. Test streamed phrase callbacks and the final callback independently. Record
   whether callbacks arrive while generation is still running or only after it
   finishes. If the runtime batches them, report whole-reply behavior honestly.
8. Test native `kin say` output separately and record audio-credit use. A working
   connector voice does not establish native-voice success.
9. Revoke the pairing, retry an old request, and confirm it cannot do new work.
   Remove the app and its stored permissions when the pilot ends.

Do not make production calls or claim App Library availability during this proof.

## Voice benchmark

For the eventual call pilot, score at least 50 turns per voice over the same
prompt set, with cold and warm app runs reported separately. Counterbalance voice
order, then expand the selected path to at least 100 scored turns before relying
on p95 for release. Include short replies, longer replies, pauses, interruptions and recovery.
Report the sample count, completed turns, failures/timeouts, p50, p95 and maximum.
Failed turns must remain visible and must not silently disappear from results.

Measure from the caller's last audible word to the first audible word of the real
reply at the handset. A greeting, thinking cue or filler does not qualify.
Correlate handset timing with transcript finalization, dispatch, app startup,
first phrase, synthesis startup and room playback. Backend timings alone cannot
prove when the caller actually hears the response. Avoid subtracting timestamps
from unsynchronized clocks.

Proposed acceptance targets, not measured results: substantive-response p50 at
most 3 seconds, p95 at most 6 seconds, and interruption stopping stale playback
within 500 milliseconds. Decide targets before scoring; document any decision to
change them. Also record stalls, clipped phrases, intelligibility and credit use.
If phrase streaming is unavailable, benchmark whole replies against the same
criteria and disclose the limitation.

## Physical iPhone acceptance

The following remain pending until executed with a subscriber account, verified
iPhone and eligible Chert line:

- Complete signup, phone verification, pairing, reconnect, revoke and removal.
  Refuse an occupied line without replacing its existing connector.
- Make an inbound FaceTime Audio call, verify a spoken detail in ordinary Kin
  chat, then confirm that detail survives the next call.
- Compare both actual voice paths and confirm the preview and credit disclosure
  match what plays.
- Prove an owner-requested callback and a Kin-selected action in proactive text
  independently. Do not infer the latter from a manually invoked action.
- Check default-off opt-in, quiet hours, cooldown, daily cap, remaining minutes,
  busy line, simultaneous calls, no answer, decline, hangup and revoked pairing.
  Observe at most one dial for each accepted request and complete room cleanup.
- Disable outbound while a request is queued; disconnect during an active call.
  Verify pending work stops and active media ends.
- Inspect mobile and desktop setup, light/dark themes, accessible controls,
  voice preview, QR code, saved contact and actual call link behavior.
- Verify unauthenticated rich-link images, original asset hashes and 894 by 644
  preview dimensions, then test a real iMessage unfurl.

## Release evidence and rollback

Keep inbound, requested outbound and proactive outbound behind separate controls.
Use an allowlisted private pilot with outbound off by default, usage caps and
isolated test lines. Proactive calling stays unavailable until its action trigger
is repeatable in the real runtime. A shared App Library listing requires actual
Kindroid approval before installation is advertised.

Each handoff records the tested commit, automated check command/results, runtime
proof results, scored latency and credit use, device scenarios, unresolved issues
and tests not yet performed. A test that needs unavailable credentials or a phone
is pending, never passed or silently skipped.

Before production, rehearse disabling outbound and cancelling queued work, then
roll back to the previous verified build without dropping idempotency history.
Drain active calls where possible. If the implementation retains Nomi's single
line-holder architecture, deploy one replica with no overlapping holders until
distributed ownership is explicitly implemented and tested. Any unauthorized or
duplicate dial triggers immediate outbound disable and investigation.

## Proof recovery after a crash

The private journal fails closed if `state.lock` already exists. It never steals a
lock automatically, even if its recorded PID appears stale. Before manually
removing that one lock file, verify that the owning receiver process has stopped
and that no other process or host is using the journal directory. Preserve
`state.sealed` and the seal key; deleting state would discard replay protection.
If process ownership cannot be established, leave the lock in place.

Restart invalidates old callbacks and removes retained audio. Unfinished turns
remain uncertain and block new experiments until the operator checks the actual
Kin chat, confirms app processing is no longer active, and explicitly cancels the
uncertain operation. Expiry alone does not clear this block after a turn was
claimed. Reuse an existing idempotency key to inspect/recover an operation rather
than inventing a new key to retry its message.


## Runtime message recovery

A successful HTTP response is not proof that a phone message arrived. Only Chert's
`sent` receipt advances the inbox cursor. Unknown delivery, an ambiguous Kin send,
or a failed/oversized reply pauses that binding's message queue with its sealed
content retained. No reply is truncated or automatically resent under a new key.

Stop the connector before recovery; the command must acquire its exclusive
PostgreSQL lease. Inspect the actual Kin chat and the Chert/phone delivery record,
confirm no upstream operation is still active, and preserve the recorded message
and outbound receipt IDs. After building, run:

```sh
npm run message:reconcile -- --binding UUID --message UUID --action skip --history-reviewed --delivery-reviewed
```

`skip` deliberately advances past this message without sending it. Use
`--action confirm-delivered` only when the matching reply was actually delivered;
it requires the stored outbound receipt ID or an explicitly reviewed
`--outbound-id UUID`. A conflicting receipt is rejected. Both actions atomically
record the decision and timestamp, advance that message's cursor, clear its
pending pointer, and erase the job's sealed text/reply and its matching turn reply
while retaining receipt identity and the turn tombstone. Neither action calls Kindroid or sends a phone message.

An expired uncertain Kin turn is reconciled first; active or unexpired uncertain
turns, missing terminal turn records, changed pairings, another active turn, and
active calls are refused. Ordinary `turn:reconcile` alone does not resolve a
message job. Recheck the operator result before restarting the connector. No
physical iPhone delivery or recovery acceptance is implied by automated tests.
