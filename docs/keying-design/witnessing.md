# Keying Design: Transparency Witnessing

Part of the [keying design](../keying-design.md). Complements the
[transparency architecture ADR](./transparency-adr.md)
([#3771](https://github.com/a2f0/tearleads/issues/3771)) with the end-to-end
C2SP witnessing protocol, the transitional Cloudflare Worker witness deployment
([`packages/witness`](../../packages/witness/README.md) + Terraform), and the
config-only cutover path to independent third-party C2SP witness networks.

## Why Witnessing Exists

An append-only Merkle log signed solely by the Tearleads API prevents a server
from rewriting history behind a device that already holds a local pin, but it
cannot detect a **split view** between two users or a **cold-start rollback** on
a newly paired device: a compromised server with the log signing key can simply
sign two separate consistent trees.

External **C2SP `tlog-witness` servers** close that gap without seeing any
plaintext, tenant IDs, or object metadata:

- Witnesses receive only `(logId, treeSize, 32-byte logRoot)` plus an RFC 9162
  consistency proof from the previous tree size they cosigned.
- Once a witness cosigns tree size `n + k`, it refuses to cosign a smaller size
  `n` or any conflicting root at the same size (`409 Conflict` / `422
  Unprocessable Entity`).
- Clients verify a pinned witness quorum (`2M - N > f`) alongside the log's
  authoritative post-quantum **ML-DSA-87** signature before unwrapping keys,
  decrypting content, wrapping recipients, or publishing mutations.

See [guarantees and non-overclaiming boundaries](./transparency-adr.md#guarantees-and-non-overclaiming-boundaries)
for the exact properties closed under Option A and the residuals left open
until Option A+ / Option B (inline cold-start single-object currentness,
colluding revoked admin, first-contact identity substitution, and availability).

## End-To-End Witnessing Flow

![Transparency witnessing and client verification](../diagrams/transparency-witnessing.svg)

1. **Lock-free write & sequencing (PlanetScale Postgres):** authoritative write
   transactions enqueue canonical `v1` leaves into
   `transparency_log_pending_leaves`. A short batch sequencer validates
   per-`objectKey` `prevHash` lineage, appends height-8 RFC 6962 tiles
   (`transparency_log_tiles`), and releases the DB lock before signing.
2. **Dual-signed checkpoints:** the API Worker signs each new frontier with:
   - **ML-DSA-87** (authoritative post-quantum log signature required by every
     client), and
   - **Ed25519 `0x01`** (auxiliary C2SP `signed-note` signature used solely for
     external C2SP witness interoperability; never accepted by clients in place
     of ML-DSA-87).
3. **Isolated witnessing cron (`*/2 * * * *`):** decoupled from billing and
   blob GC, the `transparency-witnessing` job submits `POST <submissionUrl>/add-checkpoint`
   (`old <treeSize>` + RFC 9162 consistency proof + signed note) to every
   configured witness, handles `409 Conflict` (`text/x.tlog.size`) stale-size
   resyncs automatically, verifies returned `cosignature/v1` (`0x04`) lines via
   Rust `tearleads-core`, and persists the witnessed checkpoint monotonically.
   Even when `treeSize` has not changed, the cron refreshes cosignature
   timestamps every two minutes (quiet-log refresh).
4. **Unified proof envelope & client enforcement:** 29 key-seeding, policy,
   sync, and purge routes attach one deduplicated `transparencyProof` covering
   both `currentCheckpoint` (immediate ML-DSA-87 STH, so writes never block on
   external network calls) and `witnessedCheckpoint` (latest quorum-cosigned
   STH, typically 2–5 minutes old) connected by an RFC 9162 consistency proof.
   Rust clients (`tearleads-engine`) verify signatures, quorum (`2M - N > f`),
   dual-timer freshness (`15m` warning, `24h` fail-closed, `5m` max clock skew,
   64-entry bounded `unwitnessed_checkpoints` queue), and consistency before
   advancing durable SQLite pins (`transparency_log_pins`) in an atomic
   savepoint. Strict `.tlproof` v1 provenance export requires leaf inclusion
   directly inside `witnessedCheckpoint`.

## Pluggable Witness Topology And Trust Boundaries

![Cloudflare witness architecture and external cutover](../diagrams/witness-quorum-topology.svg)

Because Tearleads speaks strictly `c2sp.org/tlog-witness` over HTTPS with
standard Ed25519 `cosignature/v1` (`0x04`) witness keys, any C2SP-compliant
witness implementation plugs in purely through environment variables:

| Deployment model | Quorum | Operator independence | When to use |
| --- | --- | --- | --- |
| **Cloudflare Worker witness** ([`packages/witness`](../../packages/witness/README.md) + Terraform) | `1-of-1` (`f = 0`) staging; `3-of-4` (`f = 1`) prod | **None (same Cloudflare account as API)** | Staging validation, end-to-end protocol testing, and transitional bring-up while onboarding external witnesses. Catches accidental DB rollback/bugs and proves full client/API/cron mechanics, **not** operator compromise. |
| **Independent public C2SP witnesses** (`witness-network.org`, `litewitness` / `omniwitness`) | `1-of-1` staging; `3-of-4` or `4-of-6` (`f = 1`) prod | **Independent third parties** (distinct orgs, keys, accounts) | Production split-view and rollback protection against a compromised Tearleads API, Postgres restore, or operator. Using `4-of-6` (`f = 1`) tolerates 2 simultaneously offline community witnesses within the 24h freshness window. |
| **Future Option B org witnesses** (`tearleads-witness`) | Per-org shard policy (`tearleads-ml-dsa-87`) | **Organization-operated** | Future enterprise semantic witnesses validating `map-root` inline with post-quantum ML-DSA-87 cosignatures. |

> [!IMPORTANT]
> **Non-overclaiming boundary for self-hosted Cloudflare witnesses:** Running
> `tearleads-witness-<tier>` inside Tearleads' own Cloudflare account does
> **not** satisfy independent operator witnessing. A compromised Tearleads
> operator or Cloudflare account controls both `tearleads-platform-api-<tier>`
> and `tearleads-witness-<tier>`. Treat the Cloudflare witness stack as a
> transitional / staging deployment and cut production over to independent
> external C2SP witness operators before claiming third-party split-view
> resistance.

## Cloudflare Witness Architecture ([`packages/witness`](../../packages/witness/))

Each tier deploys one Worker and one independent Terraform custom-domain stack:

| Tier | Worker name | Custom domain (Terraform stack) | Default slots | Default API quorum |
| --- | --- | --- | --- | --- |
| Staging | `tearleads-witness-staging` | `https://witness-staging.tearleads.com` ([`terraform/stacks/staging/witness`](../../terraform/stacks/staging/witness/)) | `/w1` | `1-of-1` (`f = 0`) |
| Production | `tearleads-witness-prod` | `https://witness.tearleads.com` ([`terraform/stacks/prod/witness`](../../terraform/stacks/prod/witness/)) | `/w1` – `/w4` | `3-of-4` (`f = 1`) |

Key implementation details:

- **Endpoints:**
  - `POST /<slotId>/add-checkpoint` — full `c2sp.org/tlog-witness` endpoint
    (16 KB streaming cap, UTF-8 validation, Ed25519 `0x01` log signature check
    against `WITNESS_ALLOWED_LOGS_JSON`, RFC 9162 §2.1.4.2 consistency check
    replayed against all Lean 4 vectors in [`formal/lean/vectors/transparency.json`](../../formal/lean/vectors/transparency.json)).
  - `GET /health` — returns `{ ok, slotCount, slots }` (no secrets).
  - `GET /<slotId>/vkey` — returns the slot's public C2SP `cosignature/v1`
    (`0x04`) verifier key for operator inspection.
- **Per-`(witness public key, origin)` SQLite Durable Object
  (`WitnessLogState`):** every witness signing key + log pair maps to its own
  single-writer Durable Object holding a single-row `log_head` table (`origin`,
  `tree_size`, `root_hash_hex`, `last_cosigned_at`). Keying by signing key
  prevents slot renames from resetting head state; rotating a witness seed
  intentionally starts a fresh head. Concurrent requests serialize atomically,
  stale `oldSize` values answer `409 Conflict` with
  `Content-Type: text/x.tlog.size`, unknown origins answer `404 Not Found`,
  equal-size root conflicts answer `409 Conflict` (`text/plain`), invalid
  consistency proofs answer `422 Unprocessable Entity`, and the monotonic head
  commits to SQLite **before** signing the cosignature.
- **Secret isolation:** witness signing seeds live in
  `.secrets/<tier>/witness.env` (`WITNESS_SLOTS_JSON`,
  `WITNESS_ALLOWED_LOGS_JSON`), separate from `.secrets/<tier>/worker.env`. The
  API deploy script never loads witness private seeds, and retiring the
  self-hosted witness requires deleting only `witness.env`.

## Setting Up The Cloudflare Witness (Staging Or Prod)

1. **Generate paired witness and API secrets** (add `--generate-log-seeds` on a
   fresh tier without existing `TRANSPARENCY_LOG_SIGNING_CONFIG_JSON`; keep an
   offline backup of both files):

   ```sh
   # Staging (default: 1 slot w1, 1-of-1, f=0)
   bun packages/witness/scripts/generateWitnessEnv.ts \
     --tier staging --domain tearleads.com --generate-log-seeds

   # Production (default: 4 slots w1..w4, 3-of-4, f=1)
   bun packages/witness/scripts/generateWitnessEnv.ts \
     --tier prod --domain tearleads.com --generate-log-seeds
   ```

   Write the `# .secrets/<tier>/witness.env` block to
   `.secrets/<tier>/witness.env` (`chmod 600`) and append the
   `# .secrets/<tier>/worker.env` block to `.secrets/<tier>/worker.env`.

2. **Deploy the witness Worker and Terraform custom domain** (must be reachable
   before `deployApi.sh` bootstraps tree size `0`):

   ```sh
   ./scripts/deploy/deployStagingWitness.sh    # or deployProductionWitness.sh
   curl -fsS https://witness-staging.tearleads.com/health
   curl -fsS https://witness-staging.tearleads.com/w1/vkey
   ```

   Full tier deploys
   ([`scripts/deploy/deployStaging.sh`](../../scripts/deploy/deployStaging.sh)
   and
   [`scripts/deploy/deployProduction.sh`](../../scripts/deploy/deployProduction.sh))
   and web-only greenfield resets (`bun run soft-reset`) also validate
   `.secrets/<tier>/witness.env` (checking alignment with
   `TRANSPARENCY_ACTIVE_LOG_ID`, signing seeds, and witness keys) and deploy
   the witness automatically before `deployApi.sh` whenever `witness.env`
   exists, skipping cleanly when absent. Full tier teardowns
   (`destroyStaging.sh` / `destroyProduction.sh`) tear down the `witness`
   Terraform stack and delete `tearleads-witness-<tier>` and its SQLite Durable
   Objects via
   [`packages/witness/scripts/destroyWitness.sh`](../../packages/witness/scripts/destroyWitness.sh).
   Each soft reset [rotates the log](#rotating-the-log-for-a-reset), which
   allocates a brand-new empty `WitnessLogState` Durable Object per slot (and
   you can also run `destroyWitness.sh` beforehand if you want a completely
   fresh Worker and custom domain).

3. **Deploy the API** (on an empty database or during a
   [greenfield reset](../developer/operations/greenfield-reset.md) so tree size
   `0` provisions cleanly and every account signs `root_identity_pop`).
   `deployApi.sh` validates the witness config, runs
   [`ensureTransparencyLog.ts`](../../packages/api/scripts/ensureTransparencyLog.ts),
   and bootstraps the initial witnessed checkpoint before publishing.

4. **Export and ship the client trust manifest** (source
   `.secrets/<tier>/worker.env` first):

   ```sh
   bun packages/api/scripts/exportTransparencyManifest.ts \
     --tier staging --format dotenv-web
   bun packages/api/scripts/exportTransparencyManifest.ts \
     --tier staging --format dotenv-capacitor
   ```

   Place `BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON` /
   `VITE_TRANSPARENCY_TRUST_MANIFEST_JSON` in the tier's client build env and
   verify live log health with `tearleads transparency audit`.

## Rotating The Log For A Reset

A reset empties the database, and a log that restarted at tree size `0` under
its old `logId` would look like a split history to its witnesses and clients.
Each reset therefore needs a `logId` the tier has never used:
`transparency.tearleads.com/v1/prod`, then `/r2`, `/r3`, and so on.

`bun run soft-reset` rotates on its own when the live database already holds the
configured log and `witness.env` exists. It does so in its last preflight step,
`rotate-transparency-log`, and keeps the originals in the run's `private`
directory until the reset completes. If a run stops in that step or before
`maintenance`, the live tier still serves the old log: restore the originals
before deploying anything, or, if the step succeeded, keep the new files for the
next reset. The reset also refuses a client manifest in `app.env` that does not
pin the configured log at tree size `0`, such as one from a disaster-recovery
cutover; rotate by hand first to replace it.

For any other reset, rotate by hand just before it:

```sh
bun run rotate:transparency-log prod
```

[`rotateTransparencyLog.sh`](../../scripts/admin/rotateTransparencyLog.sh)
generates new log and witness seeds, keeps the witness count and quorum, and
rewrites `worker.env`, `witness.env`, and the client manifests already in
`app.env` together, after checking them against each other. It refuses a quorum
with any [external witness](#cutting-over-to-independent-external-c2sp-witnesses),
which must accept the new log first. Until the reset, the live database still
holds the old log, so do not deploy the API, witness, or apps in between.
Clients never accept a `logId` their manifest does not pin: rebuild desktop and
mobile releases that shipped the old one. Windows builds read the manifest from
the GitHub variable `TRANSPARENCY_TRUST_MANIFEST_STAGING_JSON` or
`TRANSPARENCY_TRUST_MANIFEST_PRODUCTION_JSON`, so update it first if it is set.

## Cutting Over To Independent External C2SP Witnesses

Switching from the self-hosted Cloudflare witness to external operators (such
as [Witness Network](https://witness-network.org/) — free community-run C2SP
witnesses, or independent `litewitness` / `omniwitness` hosts) requires **zero
code or cipher-suite changes** (all external witnesses use the same Ed25519
`cosignature/v1` `0x04` format; do not enable optional ML-DSA-44 witness keys
since Tearleads enforces `0x04` Ed25519 at the external C2SP boundary):

1. **Choose a fresh `logId`** for the reset/cutover epoch (for example
   `transparency.tearleads.com/v1/prod/r2`) and derive its public Ed25519 `0x01`
   C2SP `vkey` (printed in comments by `generateWitnessEnv.ts`, or derived from
   `c2spEd25519SeedBase64`).
2. **Onboard the `logId` and public `vkey` with external C2SP witnesses** (for
   `witness-network.org`, email `participate@lists.witness-network.org` with
   your origin, public `vkey`, `qpd 1440` for the 2-minute cron plus headroom,
   and operator contact). Prefer `4-of-6` (`f = 1`) over `3-of-4` when using
   community-run witnesses so two simultaneous outages stay within the 24-hour
   freshness budget.
3. **Update `.secrets/<tier>/worker.env`:** set `TRANSPARENCY_ACTIVE_LOG_ID` to
   the fresh `logId`, update `TRANSPARENCY_LOG_SIGNING_CONFIG_JSON`, and replace
   `TRANSPARENCY_WITNESS_CONFIG_JSON` with the external witnesses' HTTPS
   `submissionUrl`s, `vkey`s, `requiredWitnesses`, and `maxColludingFaults`.
4. **Remove `.secrets/<tier>/witness.env`**, run the reset + API deploy (passing
   `TRANSPARENCY_ACTIVE_LOG_ID_RESET=1` and, if rotating seeds,
   `TRANSPARENCY_LOG_SIGNING_CONFIG_RESET=1`), and re-export + ship the new
   client trust manifest via `exportTransparencyManifest.ts`.
5. **Tear down the retired Cloudflare witness** once clients have moved off the
   old epoch:

   ```sh
   packages/witness/scripts/destroyWitness.sh staging  # requires teardown guard for prod
   ```
