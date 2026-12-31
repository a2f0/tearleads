# Cloudflare C2SP Witness Worker (`witness`)

Standalone Cloudflare Worker + SQLite Durable Object (`WitnessLogState`)
implementing the [`c2sp.org/tlog-witness`](https://c2sp.org/tlog-witness)
protocol with RFC 9162 §2.1.4.2 consistency verification (replayed against
Tearleads' Lean 4 vectors) and Ed25519 `cosignature/v1` (`0x04`) cosignatures.

See [`docs/keying-design/witnessing.md`](../../docs/keying-design/witnessing.md)
for the end-to-end architecture, diagrams, trust-boundary caveats, and the
config-only cutover runbook to independent third-party C2SP witness networks.

## Endpoints

| Route | Purpose |
| --- | --- |
| `POST /<slotId>/add-checkpoint` | Standard `c2sp.org/tlog-witness` submission endpoint (`404` unknown origin, `403` bad log sig, `409` `text/x.tlog.size` stale size or `text/plain` equal-size root conflict, `422` invalid RFC 9162 proof, `200` `cosignature/v1`) |
| `GET /health` | Non-secret health check returning `{ ok, slotCount, slots }` |
| `GET /<slotId>/vkey` | Public C2SP `cosignature/v1` (`0x04`) verifier key for `<slotId>` |

## Workers And Terraform Stacks

- **Staging:** Worker `tearleads-witness-staging`, custom domain
  `https://witness-staging.tearleads.com`, Terraform stack
  [`terraform/stacks/staging/witness`](../../terraform/stacks/staging/witness/),
  wrapper [`terraform/scripts/run-witness-stack.sh`](../../terraform/scripts/run-witness-stack.sh).
- **Production:** Worker `tearleads-witness-prod`, custom domain
  `https://witness.tearleads.com`, Terraform stack
  [`terraform/stacks/prod/witness`](../../terraform/stacks/prod/witness/).

## Operator Commands

```sh
# Generate starter .secrets/<tier>/witness.env and worker.env blocks
bun packages/witness/scripts/generateWitnessEnv.ts --tier staging --domain tearleads.com --generate-log-seeds

# Validate WITNESS_SLOTS_JSON and WITNESS_ALLOWED_LOGS_JSON from env
bun packages/witness/scripts/validateWitnessEnv.ts

# Deploy Worker + Terraform custom domain (supports --dry-run and --skip-terraform)
./scripts/deploy/deployStagingWitness.sh
./scripts/deploy/deployProductionWitness.sh

# Run unit, Durable Object SQLite, and Lean 4 consistency vector tests
bun run --cwd packages/witness test
```
