<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/chert-logo-white.png">
    <img src="assets/chert-logo.png" alt="Chert" width="320">
  </picture>
</p>
<p align="center"><sub><b>Kindroid connected</b> · message and call your Kin</sub></p>

# Message and call your Kindroid Kin

This connector pairs one subscriber Kin with a verified Chert phone and line. It
supports inbound FaceTime Audio, streamed connector speech or native Kindroid
speech, and separately opted-in callbacks from the owner or the Kin's app action.
Customer account keys stay inside Kindroid's service-token field. The owner-authorized
public demo uses a separate server-held key pinned to Gary's existing test Kin.

## What this repository is for

The connector carries messages, calls, transcription and reply audio on a Chert
line. Kindroid generates the dialogue, retaining the selected Kin's personality,
memory and shared conversation. The subscriber's private Kindroid App sends turns
to Kindroid and streams replies back; its service-token key stays inside Kindroid.

## Set up

**Try the shared demo:** open the [live connector](https://connector-production-e16ff86e.up.railway.app/),
get a hello code, copy and send it through iMessage, then use **Call Kin** after
verification. No Chert account is needed for this shared demo. Messages use Gary's
existing test Kin and shared conversation; don't send private information.

**Connect your own Kin:** expand personal setup on the same page, connect Chert,
verify your phone and select an eligible line, then pair the private calling app
in Kindroid Apps. Customer calls remain pilot-gated. Callbacks are a separate
opt-in and remain disabled in the current production configuration.


The private runtime proof passed; see [measured results](docs/runtime-proof-results.md).
The callable service is implemented and under private acceptance testing. Physical
iPhone calls, actual reply latency, proactive action selection, and iMessage unfurls
must pass before general production enablement. A shared App Library listing is
not approved or advertised.

## Run and validate

Node 22+, PostgreSQL 16, and ffmpeg are required. The Docker image includes ffmpeg
and the native speech/VAD dependencies. Keep one service replica.

```sh
npm ci
npm run check
KINDROID_TEST_POSTGRES_BIN=/path/to/postgresql/bin npx vitest run tests/production-turn-postgres.test.ts
npm run build
npm run db:migrate
npm start
```

Configure the fields in `.env.example` through the deployment secret store or the
process environment; the service does not automatically load a `.env` file. Generate
a random 32-byte base64 `SEAL_KEY` and a separate Chert client credential. The Chert
control plane needs the matching Kindroid routes and reviewed additive migrations.
Never configure customer `kn_` keys on this server. `KINDROID_DEMO_API_KEY` is reserved
for the owner-authorized shared demo and is never exposed through a public endpoint.

`SETUP_ENABLED`, `CALLS_ENABLED`, and `OUTBOUND_ENABLED` default off. Public setup
can be opened with `SETUP_ENABLED=true` while calls remain paused. `PILOT_PROJECT_IDS` is an explicit
call allowlist even when public setup is open; an empty list permits no calls.
The database migration is a separate command; runtime startup checks the
schema and obtains an exclusive database lease. Lost leases stop the process.

See [simpler onboarding, messaging and demo](docs/simple-connector.md),
[deployment and acceptance](docs/callable-deployment.md),
[Chert integration](docs/chert-integration.md), and [runtime protocol](docs/runtime-contract.md).
The original proof commands below remain available for isolated provider experiments.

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
