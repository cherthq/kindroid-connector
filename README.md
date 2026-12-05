<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/chert-logo-white.png">
    <img src="assets/chert-logo.png" alt="Chert" width="320">
  </picture>
</p>
<p align="center"><sub><b>Kindroid connected</b> · call your Kin on FaceTime Audio</sub></p>

# Kindroid connector

The first implementation milestone is a dependency-free Node 22+ app and local
receiver that test Kindroid's separate streaming return path. It is not the full
FaceTime connector. No phone call, Chert grant, production deployment, or App Library
installation is enabled here. The live subscriber-runtime proof passed on 5 December
2026; see [runtime proof results](docs/runtime-proof-results.md).

## What this repository is for

A Kindroid subscriber already talks to a Kin in text. This connector lets them call
that same Kin from a verified iPhone over FaceTime Audio, and, with a separate opt-in,
lets the Kin call them back. Every spoken turn goes to the Kin's main chat, so the Kin
keeps its personality, its memory and the conversation, and the exchange shows up in
the regular Kin chat.

A small Kindroid App, installed in the subscriber's own Kindroid account, sends each
turn to Kindroid and streams the reply back. The subscriber's Kindroid key stays in
Kindroid's own service-token field and never reaches the connector. The connector
carries the call, the transcription and the reply audio on a Chert line.

This repository is built in milestones. Today it holds the private runtime proof: the
Kindroid App, the proof receiver and the operator command line tool that showed pairing,
main-chat replies, streamed phrases and native voice audio work in a real subscriber
account. The FaceTime calling service, owner onboarding and callbacks come next; see
[PLAN.md](PLAN.md) and [Chert integration](docs/chert-integration.md).

## Set up

**Planned owner setup** (not live yet):

1. **Connect Chert.** Sign in or create a Chert account, verify your phone and pick a line.
2. **Connect your Kin.** Open the calling app in Kindroid Apps (Safari on iPhone), choose
   one Kin and approve its permissions. Your Kindroid key stays in Kindroid.
3. **Try FaceTime Audio.** Choose **Call [Kin name]** or **Save contact**. **Let [Kin name]
   call me** starts off and has quiet hours, a daily cap and a visible off switch.

**Run the private runtime proof today:** check the code with `npm ci --ignore-scripts`
and `npm run check`, then follow
[Run a private subscriber experiment](#run-a-private-subscriber-experiment) below. It needs
a participating Kindroid subscriber, a private HTTPS origin and synthetic prompts.

## What works locally

- Generate an Ed25519 identity and separate random operator/app credentials.
- Generate a private installable Kindroid app with exact-host permissions and
  service-bound token placeholders. The Kindroid account API key never reaches Chert.
- Pair one installed app and one Kin; reject replacement or foreign bindings.
- Sign short-lived turns, claim each durably before sending a user message, and
  receive ordered, authenticated phrase callbacks while the reply streams.
- Generate whole-reply native MP3 through `kin say --kin`, upload privately, and
  download through an authenticated operator route. Native speech uses audio credits.
- Fail closed on uncertain sends, restart, revocation, expired claims, conflicting
  retries, and stale callbacks. There is no automatic chat resend or dial capability.

Tests exercise the real app and receiver code with fake external services. They do
not establish Kindroid runtime permissions, real speech quality, or FaceTime latency.
See [validation](docs/validation.md), [protocol](docs/runtime-contract.md), and
[Chert integration dependencies](docs/chert-integration.md).

## Local checks

```sh
npm ci --ignore-scripts
npm run check
```

There are no runtime or development dependencies. `check` syntax-checks JavaScript
and runs Node's test runner. CI checks Node 22 and 24. Tests make no external API
calls and need no keys or subscription.

## Run a private subscriber experiment

Use a participating subscriber's Kin and synthetic, non-sensitive prompts. Start
with one text round trip; a physical iPhone is not needed for this runtime step.

1. Choose a private staging HTTPS origin or an ephemeral tunnel to loopback port
   8787. The receiver is a separate process and never binds a LAN interface.
   For an installed Cloudflare tunnel client, `cloudflared tunnel --url
   http://127.0.0.1:8787` prints a temporary HTTPS origin. The service-bound grants
   pin that hostname; changing it requires a regenerated app and permission approval.
2. Find the selected Kin ID in its settings. Create private local configuration:

   ```sh
   npm run proof:init -- --kin-id SELECTED_KIN_ID --origin https://YOUR_TEST_ORIGIN
   npm run proof:start
   ```

   This creates `.proof/private.json` with permissions 0600, containing the signing
   key, sealing key and two tokens. It refuses to overwrite an existing file. Keep
   this directory private. Use `PROOF_CONFIG` for an alternative private path and
   `PROOF_PORT` for a different local port. No token is printed.
3. In another terminal, run `npm run proof:bundle`. It creates a new ignored
   `artifacts/kin-app-...` directory with only app code, manifest and public pairing
   configuration. The directory is the app repository root. It has no tokens or
   private keys. Do not publish this per-subscriber bundle to a public repository.
4. Configure the subscriber's **Apps coding-tool key** (`kk_...`) as `KIN_TOKEN`
   in the upload process's environment. It is distinct from the account API key.
   Download the official CLI from the [developer guide](https://downloads.kinusercontent.com/workshop/GUIDE.md)
   into a private tools directory outside the bundle. Initialize and commit the
   generated bundle as a local git repository, then use the documented
   `KIN_PROGRAM=chert-private-proof node /path/to/kin.mjs send .` from that directory.
   No upload happens automatically from any npm script.
5. On iPhone, use Safari to open Kindroid Apps. Approve the pending app, attach only
   the selected Kin, and fill its service-token fields: the account API key (`kn_...`)
   under Kindroid, and `appToken` from the private configuration under Chert.
   Never enter the operator token there. The Kindroid key has account-wide power;
   the service-bound placeholder restricts its destination, not its account scope.
6. Open the app panel and press **Pair with test receiver**. Verify registration:

   ```sh
   npm run proof:run -- status
   ```

7. Send a synthetic prompt on stdin so it is not a command argument:

   ```sh
   printf '%s' 'Remember that my test kite is green. Reply in two sentences.' |
     npm run proof:run -- turn --voice connector
   ```

   The CLI prints the request ID before dispatch, then the turn ID. Preserve the
   request ID if the command times out. Inspect with
   `npm run proof:run -- result --turn-id TURN_UUID`. Check the actual exchange in
   the ordinary Kin chat. The receiver does not retain prompt or reply text.
8. Repeat with `--voice native`. When complete, immediately download the MP3 with
   `npm run proof:run -- audio --turn-id TURN_UUID --out .proof/reply.mp3` and listen.
   Download before the next experiment or the 120-second turn expiry. The receiver
   retains at most the latest native audio; revocation, cancellation and restart
   remove it. Remove downloaded audio when finished.

Both voice modes report **receiver dispatch-to-callback timing**, not last spoken
word to audible reply. Connector mode currently returns text phrases, not synthesized
speech. Physical voice benchmarking belongs to the subsequent FaceTime milestone.
The Kindroid CLI polls native generation, and app cold starts/queueing can add delay.
Library copies also have a combined 60 media generations/hour ceiling. Do not run
an aggressive polling or native-generation loop.

## Failure and cleanup

- One proof receiver process may hold the store. It writes an encrypted atomic
  journal, retaining operation IDs and event hashes instead of conversation text.
- After a process crash, a leftover `.proof/journal/state.lock` deliberately blocks
  startup. Verify the old process is stopped before removing that lock. Never start
  a second process over the same state or copy the journal into another live process.
- A claimed turn with an unknown outcome blocks new work, including after restart
  and expiry. First inspect the actual Kin chat and app run, and wait until processing
  has stopped. Then `npm run proof:run -- cancel --reconciled` invalidates the old
  synthetic call and releases the block. This does not undo a message already sent.
  Never rerun an uncertain prompt under a new request ID without reconciliation.
- `npm run proof:run -- revoke` permanently disables the pairing and deletes queued
  audio. Stop the receiver and tunnel, then remove the app and its service tokens in
  Kindroid. A fresh pairing requires a fresh private proof configuration and store.
- The store is bounded to 500 experiments. Archive/delete it only after reconciliation
  and revocation; it is a pilot tool, not the production Postgres implementation.
- Operators use loopback by default. `PROOF_OPERATOR_ORIGIN` can select another
  loopback port or the configured HTTPS receiver; tokens never travel over public HTTP.

## Next gates

Prove actual Kindroid registration, streaming callback timing, native audio delivery,
and persistence in main chat. Then implement scoped Chert authorization and inbound
FaceTime, compare real handset latency, add opt-in callbacks and final onboarding.
Production stays off until the physical-device checks in the validation runbook pass.
