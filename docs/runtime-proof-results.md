# Private Kindroid runtime proof results

Evidence date: 2026-12-05. These observations cover a private app and proof receiver,
not a production connector or a FaceTime call.

- Source commit: `a44774a66666171f7024b0653b9b3106fcc4ccfe`.
- Deployed Kindroid app hash:
  `884349e0fa07402e6c310d548d1de8a3361dbce7922837b8e58bcae8467c33a1`.
- The user-only pair action completed and the receiver reported `registered: true`.
  The app had exactly one attached Kin.

## Observed real-runtime results

| Check | Result | Evidence and limits |
| --- | --- | --- |
| App pairing | Passed | Real pair action completed; authenticated registration succeeded for the selected Kin. |
| Main-chat phrase return | Passed | The initial connector-mode turn completed with two phrases, 64 characters and three events. The first phrase was observed while the receiver remained in `running` state. A subsequent continuity turn also completed. |
| Early upstream streaming | Not established | A callback arrived before the terminal callback. There was no direct timestamp for completion of upstream generation, so this does not establish when generation finished. |
| Native audio generation and return | Passed | One native turn completed and returned a 28,046-byte MP3; full `ffmpeg` decoding passed. The audio duration was 1.68 seconds, 44.1 kHz, mono. |
| Native listening and credit use | Pending | Audible quality, voice fidelity and the audio-credit balance change were not verified. |
| Ordinary Kin chat | Passed for all three observed turns | The actual regular-chat UI showed each synthetic test prompt once and its corresponding reply once. |
| Cross-turn continuity | Passed for one follow-up | A third turn asked for an earlier synthetic detail without repeating its value. The regular-chat reply recalled the correct value once. This is chat continuity, not cross-call memory. |
| Operator-request deduplication | Passed | Repeating the initial request with the same idempotency key returned its original completed turn with `duplicate: true`. The regular-chat UI still showed the original prompt and reply exactly once. |
| Replayed app-webhook suppression | Pending live validation | The operator retry did not replay delivery to the app webhook. Automated coverage exists; that distinct live scenario was not exercised. |
| Receiver revocation | Passed | After all three turns completed, receiver revocation returned `ok: true`. A new operator turn was rejected with `pairing_revoked`; CLI exit status 1 was expected. No signed app-webhook replay was attempted. |

The test content was synthetic. This record intentionally excludes account
identity, Kin identity, credentials, webhook addresses and conversation text.

## Receiver timings

All durations below are milliseconds from receiver turn creation. They include
dispatch and app startup/queueing. They are not caller-speech-to-audible-reply
latency. There are two observed connector turns and one native turn, with no
controlled cold/warm classification and no percentile claim.

| Mode | Turn ID | Claim | First phrase | Native upload | Completion |
| --- | --- | ---: | ---: | ---: | ---: |
| Connector | `46e6fb5b-e877-4a42-af09-884e24f456ca` | 5,543 | 6,990 | Not applicable | 7,537 |
| Native | `bae5b5f5-11e0-48f0-9399-526c1b5b244a` | 4,843 | Not applicable | 14,916 | 15,422 |
| Connector continuity | `03f67ceb-e037-4119-a52c-71742bc2696e` | 7,347 | 9,261 | Not applicable | 9,621 |

The continuity turn returned one phrase, 12 characters and two events. The
operator retry used request ID `222fca5b-7ad2-401d-a5d7-f507dae18b26` and returned
the initial connector turn rather than creating a fourth turn.

Connector mode here means text phrases returned to the proof receiver. It did
not synthesize or play connector speech. Native mode generated and transported
an MP3; neither mode traversed a FaceTime media bridge.

## End-of-session cleanup

All three turns were complete before receiver revocation. After confirming the
revocation and rejection of new operator work, the private receiver and temporary
tunnel processes were stopped with `SIGTERM` after their process IDs and commands
were verified. Encrypted state was preserved. This establishes receiver-side
revocation and process cleanup; it does not establish app removal, removal of
stored Kindroid permissions, or rejection of a replayed signed app webhook.

## Remaining gates

The result establishes that this installed app can pair, send a main-chat turn,
return phrase callbacks, preserve a synthetic detail across chat turns, suppress
an operator request replay, and generate/return decodable native audio under the
tested permissions. `npm run check` was rerun and passed all 61 automated tests
with zero failures or skips. These checks do not satisfy the planned call-quality
or release acceptance criteria.

Pending work includes controlled idle/warm repeat runs, live app-webhook replay
checks, native listening and credit accounting, the Chert grant and
verified-phone binding, inbound FaceTime transport, cross-call memory,
interruption/playback behavior, and handset latency benchmarks. Owner onboarding,
requested callbacks, proactive action invocation, outbound policy/race tests,
physical iPhone acceptance, rich-link unfurl and App Library approval also remain
unverified. No production calling capability is established by this proof.

Use [the validation runbook](validation.md) for the full test matrix and proposed
latency targets. Keep subsequent observations separate from these three runs and
record failures or uncertain outcomes alongside successful results.
