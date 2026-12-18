---
name: greenfield-reset
description: Scrub obsolete compatibility paths, ship the changes, then destroy and rebuild Tearleads application infrastructure and release every supported app for the requested environments. Use for an intentional fresh-data environment reset; ordinary Git checkout resets use the reset skill.
---

# Greenfield Reset

Reset the requested Tearleads environments from one reviewed, merged revision,
using [`softReset.ts`](../../../scripts/deploy/softReset/softReset.ts) for the
application data reset and the repository's release scripts for native/desktop
artifacts. Support `staging`, `prod`/`production`, or `all`/`both`. Creating or
reviewing this skill does not request a reset.

## Scope and authorization

- Resolve environments from the current request and conversation. Never infer
  production deletion from a bare, ambiguous “reset.” If scope is missing, run
  local-only `bun run soft-reset --audit` (and read-only stack `output`/`plan`
  inspections per the runbook when credentials exist), then ask one concrete
  scope question before any destructive operation.
- An explicit request to destroy and rebuild an identified environment already
  authorizes its application database, blob storage, server, and replacement
  runtime credentials. Immediately before each destructive phase, summarize
  the inspected plan and live server/database/bucket identities (`soft-reset`
  records `plan-summary.json` and verifies identities before downtime) and
  verify they still match that request. Continue under the existing
  authorization when they match. If the scope or identities differ, stop and
  resolve that concrete discrepancy before deletion. A completed past reset does
  not authorize a new reset task.
- A full invocation includes the compatibility scrub, `ship-pr` for necessary
  source changes, `bun run soft-reset` infrastructure rebuild, all supported
  release targets, and website refresh. Honor explicit narrower scope,
  including web-only (`soft-reset` only), local `--audit`, or non-destructive
  Terraform plan inspection requests.
- Preserve Terraform backend state, downloadable release buckets, signing
  credentials, store registrations, and payment-provider configuration. Treat
  deletion of external provider records as separate scope; inventory them and
  report any unresolved associations.
- Read [the infrastructure runbook](../../../docs/developer/operations/greenfield-reset.md)
  before preparing teardown, including its soft-reset and external-state
  sections. Read [the release runbook](../../../docs/developer/operations/greenfield-reset-releases.md)
  before preflighting or starting releases. Re-read the current scripts and
  linked subsystem docs where behavior matters; live identities and tool
  versions must come from the current checkout and providers.

## Workflow

1. **Inventory and preflight.** Run `bun run soft-reset [prod|staging|both] --audit`
   for heuristic local checks of journaled API Drizzle (`0000_greenfield_baseline`
   onward) and contiguous client SQLite migration ledgers, strict backup-version
   refusal, absence of temporary OpenAPI compatibility ignore files or foreign
   Terraform overrides, and absence of active
   `~/.local/state/tearleads-soft-reset/*.lock` locks. Capture release manifests,
   store build numbers, signing, Docker, and store access before downtime when
   native/desktop releases are in scope. Resolve concrete blockers (such as
   stale screenshot provenance via `take-screenshots`) before destroying a
   healthy environment.
2. **Scrub and ship.** A greenfield reset is an opportunity to delete transitional
   compatibility scaffolding while data is being wiped anyway. Audit callers and
   tests across these named targets and gut what is no longer earned:
   - **OpenAPI and wire shims:** remove temporary flag-day bypass files
     (`scripts/checks/openApiCompatibilityErrors.ignore`,
     `scripts/checks/openApiCustomCompatibility.ignore`), rollout-only optional
     request/response fields, and dual-version routes or validators across
     `@tearleads/validators`, `@tearleads/api-client`, and `packages/api`.
   - **Dual readers, dual writers, and fallback decoders:** collapse legacy
     envelope, write-header, discovery-cursor, WebSocket-frame, rotation-baseline,
     and multipart blob-stage fallback branches in `packages/api` and
     `packages/client-sdk` to the single canonical format.
   - **Transitional schema paths (without collapsing migrations):** remove
     unledgered `SqlTableSchema.migrate` shims on app host projection tables
     that only upgraded pre-reset local state, and tighten or drop
     nullable-for-rollout API columns or fallback joins via **new append-only**
     migrations. Never collapse, edit, or delete shipped API Drizzle or client
     SQLite migration steps.
   - **Backup, keyring, and local-storage bridges:** remove pre-current
     [`BACKUP_FORMAT_VERSION`](../../../packages/client-sdk/src/data/backup/backupConstants.ts)
     converters, obsolete column bridges in `packages/app/src/providers/db/`
     (`securityAnchorBackupMerge.ts` and sibling validators, bumping
     `BACKUP_FORMAT_VERSION` whenever retiring an older local-schema backup
     shape), legacy OPFS/IndexedDB/keyring key fallbacks, and retired
     key-package import aliases.
   - **SDK, app, and Worker rollout flags:** prune pass-through re-export shims,
     deprecated
     [`TearleadsOptions`](../../../packages/client-sdk/src/TearleadsOptions.ts)
     or root barrel exports (updating public SDK docs in lockstep), and one-off
     rollout Worker defines or env toggles.
   - **Phantom pre-identity fallbacks and orphaned provider controls:** audit
     app providers (`packages/app/src/providers/`) and client storage boundaries
     for fallback database/cache names that no production path opens, runtime
     states whose trigger UI was removed (along with recovery controls or waiter
     branches that only handle that unreachable state), duplicate identical
     context callbacks, and context methods/setters with zero production
     callers (Knip misses properties on a live context object or test-only
     methods, so verify non-test callers directly).
   - **Deploy, CLI, and release aliases:** remove retired script or flag aliases
     once callers migrate, obsolete desktop updater/manifest channel aliases,
     and one-off backfill helpers.
   - **Legacy-acceptance fixtures:** delete positive tests that only exercise
     accepting or converting retired shapes.

   **Guardrails to preserve:** keep fresh schema initialization, strict refusal
   of obsolete shapes
   ([`assertExactKeys`](../../../packages/crypto/src/keying/core/shared.ts),
   `BACKUP_FORMAT_VERSION`,
   [`LOCAL_SCHEMA_BASELINE_VERSION`](../../../packages/core/crates/tearleads-client/src/persistence/migrations.rs),
   and negative security tests proving refusal), ordinary sync and purge
   recovery, and signed-history verification. Make only justified changes. If
   there are changes, run the matching checks and invoke the sibling
   [ship-pr](../ship-pr/SKILL.md) end to end, titling the PR `refactor` or
   `cleanup` with `greenfield` in its description (for example
   `cleanup: drop greenfield backup bridges`) so the metrics site records it. Do
   not begin teardown while that PR remains unmerged or a required check is
   failing. Once it merges, ship the refreshed line counts and API surface using
   `bun run metrics:lines --pr <number> --agent "<agent>" --effort "<effort>"`
   as [cleanup passes](../../../packages/metrics/README.md#cleanup-passes)
   describes, before freezing. If the audit is clean, record that result without
   making an empty PR. Freeze the clean merged `origin/main` commit used for
   every deployment and release (`soft-reset` refuses unmerged commits when
   `origin` is configured).
3. **Destroy and rebuild via `soft-reset`.** Process one environment through
   restored service before taking the next down. Run the hardened soft-reset
   command from the clean merged checkout:

   ```sh
   bun run soft-reset staging --apply --confirm "RESET staging APPLICATION DATA"
   bun run soft-reset prod --apply --confirm "RESET prod APPLICATION DATA"
   bun run soft-reset both --apply --confirm "RESET staging AND prod APPLICATION DATA"
   ```

   `both` processes `staging` completely through `verify-public` before starting
   `prod`; run the single-tier commands in reverse only when the user explicitly
   requests `prod` first. `soft-reset` enforces the reset boundary
   automatically: local compatibility
   and merged-`origin/main` checks in `credentials`, inspected byte-bound
   Terraform destroy/create plans with scoped temporary `soft_reset_override.tf`
   files, in-place `packages/api/scripts/deployApiMaintenance.sh <tier>` with
   its 60-second drain and post-drain HTTP `503` (`x-tearleads-maintenance:
   reset`) + hostname verification (never `wrangler delete`, which detaches
   custom domains and caches NXDOMAIN), Postgres and blob R2 replacement, API
   migration and empty application-table schema verification against the full
   journal (allowing post-deploy cron rows in `job_runs`), web and website
   deployment, and public health checks.
4. **Release every selected target.** When native/desktop releases are in scope,
   follow the release matrix and concurrency rules in the release runbook.
   Preserve the frozen source revision throughout. Record real exit statuses,
   installer hashes, and resolved store build numbers. Wait for notarization
   and store processing; a quiet log alone is not failure.
5. **Refresh and verify.** Redeploy each website after all desktop uploads so
   built-in download links resolve to the new installers. Verify public
   installer bytes against this run's builds, current website links, store
   acceptance, API/web/demo health, and the scoped functional smoke checks.
   Publish the metrics site from the frozen revision for each reset tier
   (`scripts/deploy/deployProductionMetrics.sh --skip-terraform`, and the
   staging script for staging; refresh the external reviews summary with
   matrix's `bun run reviews:report` first or pass `--without-reviews`), since
   `soft-reset` does not deploy it, and check that its Codebase Lines tab lists
   the scrub. Review leftover resources and restored production protections.

## Resume and reporting

`soft-reset` writes mode-0700 operational records and per-tier locks under
`~/.local/state/tearleads-soft-reset/` (`timings.json`, `identities-before.json`,
`identities-after.json`, `plan-summary.json`, `schema.json`, and `summary.json`).
Keep release-phase records in a `greenfield-<run-id>/` directory in the
session's private scratchpad, never under `.secrets` or the checkout. Plans and
raw outputs can contain credentials; never publish them or copy a prior run's
credentials into the skill. Delete temporary release scratchpad records once
the work ships.

A `soft-reset` failure during pre-cloud local preflight (`credentials`,
`install-dependencies`, `runtime-build`, `devkit-config`, `website-readiness`,
or `web-readiness`) without interruption or automatic descendant cleanup makes
no cloud calls and releases its lock automatically; fix the reported issue and
rerun the command (or rerun `prod` only if `staging` already completed under
`both`). Any cloud-phase, interrupted, or descendant-cleanup failure preserves
`~/.local/state/tearleads-soft-reset/<tier>.lock` and `private/` logs with no
rollback: inspect live state per the infrastructure runbook and recover
manually rather than blindly rerunning destructive steps.
For release phases, reuse success records only for the same run, revision, and
artifact/build identity with provider readback, and never re-upload a build
just because a logging or build-number capture helper failed. Continue
independent authorized release work while an external store step is pending.
Report any credential, permission, or provider failure with the exact remaining
step; do not mark the reset complete while required work is pending.

Finish with the PR/revision, reset environments (including before/after database
branch IDs and migration counts from `summary.json`), deployed services, desktop
verification, mobile build numbers and actual channels, retained external state
(including client-device local data reset guidance and external billing records),
and any incomplete work. A TestFlight or Play internal upload must be described
as such. Leave the source checkout clean when shipping and releasing have
completed.
