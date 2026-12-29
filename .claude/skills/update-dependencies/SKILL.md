---
name: update-dependencies
description: Update dependencies, runtimes, tools, and CI pins with compatibility checks and safe previews; ship through review, CI, and release verification.
---

# Update Dependencies

Use the repository's package managers and installed `agent-tool`. Read `AGENTS.md`,
README, dependency-maintenance docs, and linked setup/release docs first. Update
applicable dependencies throughout the repository, including workspaces and
examples, then ship through [ship-pr](../ship-pr/SKILL.md) and verify normal
merge-triggered publication or deployment unless a narrower scope was requested
(default merge subject: `chore: update dependencies`). This does not authorize
standalone infrastructure applies, deployments, or global tool changes.

## Setup and sync

After a fetch, base integration, or pin change, verify `agent-tool --version`
matches the declared pin before trusting its commands or skills. Screen install
scripts and hooks first, then run the documented frozen install on the pinned
runtime (prepend the `.mise.toml` tool bin dir to `PATH` and print its version;
never fetch an unpinned CLI or alter global tools). For Bun repos, use
`agent-tool bun install` when the CLI already matches.

After upgrading `@a2f0/agent-tool`, run the repository's skill/permission sync
scripts (or directly `agent-tool skills install --harness <scope> --apply` and
`agent-tool permissions install --apply`), preserving existing harness scopes
and committing updated ownership manifests alongside generated files. Name any
added or removed rules file in the PR.

## Safety before execution

**Always dry-run before any infrastructure apply or deployment. Never destroy,
replace, or recreate a resource during an upgrade.** Trace scripts, hooks, CI
workflows, and deploy triggers before running or pushing; dry-run flags alone
are insufficient if tasks or provisioners can still mutate.

Preview with proposed versions against the real environment/backend/variables
(keep plans, state, and secrets out of Git and reports). If a preview proposes
deletion or replacement, fails, is incomplete, or cannot prove safety, skip that
compatibility group, restore only this task's edits to it, retain independent
safe upgrades, and record why. Never apply to find out; CI must enforce the same
order before any push- or merge-triggered deploy.

Read [infrastructure previews](references/infrastructure.md) whenever the
repository uses Terraform/OpenTofu (`agent-tool dependencies check-terraform-plan`),
Wrangler/D1, static web/Worker asset caching, or Ansible.

## Inventory, compatibility, and advisories

Query live registries, official releases, support matrices, and migration guides
(never remembered versions or prereleases). Inventory every pin across:
- JS/TS manifests, catalogs, overrides, lockfiles, `packageManager`/`engines`,
  and compiler/lint/build/test plugins;
- Toolchains (`.mise.toml`, `mise.lock`, `.tool-versions`, containers, CI pins);
- Python/uv/Ansible, Ruby/Bundler/CocoaPods/Swift, Rust/Cargo, Go, Gradle/JDK,
  and infrastructure locks/modules.

Group coupled dependencies and pick the newest supported combination. Preserve
pin policy (exact version, digest, full Git SHA) and intentional runtime minimums;
never force peer resolution, weaken checks, or add blanket overrides. Check
[ecosystem caveats](references/ecosystems.md) for Bun 1.5+, TypeScript 7.1+,
React Native/Expo, Capacitor 9+, Ruby/Bundler, and Python/`uv` pitfalls.

Audit baseline and proposed lockfiles (direct and transitive) with read-only
ecosystem audits (never sending private metadata to unauthorized services). For
a vulnerable transitive package, refresh within the owner's range or upgrade the
owning dependency; use a narrow security override only with compatibility
evidence, focused regression tests, rationale, and a removal condition. Never
run blind audit fixes.

## Migrate and validate

Capture baseline checks/warnings first. Migrate one compatibility group at a
time using each lockfile's owning manager on the pinned runtime:
- Bun declared dependencies: `agent-tool bun update <name[@version]>`,
  `agent-tool bun remove <name>`, and `agent-tool bun update --catalog
  <default|name> <name@version>...` (keep `catalog:` refs intact). New packages
  require `agent-tool bun add <name@version>` (asks approval); never introduce
  one by editing `package.json` and reinstalling.
- Bun transitive advisories (owning Bun 1.4.4+): `agent-tool bun update
  --resolved <name>...` (refuses any manifest or non-target lock change; inspect
  logs and re-audit; never hand-edit lockfiles).
- Published packages: validate tarballs and consumer installs with every
  supported package manager, not only the owning manager.

Run setup/hooks, frozen installs, lint, typechecks, tests, builds, smoke checks,
and safe previews (using `agent-tool run` for noisy commands and `agent-tool
logs` to inspect warnings). Fix upgrade-induced deprecations at source, add
focused behavior regression tests (not version-string assertions), re-audit the
final graph, and report any credential/platform-blocked checks accurately.

When changes depend on an internal producer release, ship and verify the
producer's published tarball before pinning consumers. Ship through
[ship-pr](../ship-pr/SKILL.md) (independent review of every changed `HEAD`
unless `review carry` accepts a base-merge/version-only bump) and re-check
deployment safety before pushing or merging.

## Report and maintenance docs

Put run-specific evidence in the PR body (or task report if stopping before PR):
inventory (old → selected versions), migrations, validation/warnings,
baseline/final audits and coverage limits, safe preview summaries, skipped or
constrained groups with reasons, security overrides and removal conditions, and
final branch/review/merge/deploy/cleanup status. Never open an issue solely to
store upgrade evidence.

Keep durable constraints, intentional pins/overrides, unresolved advisories, and
reusable procedures in `docs/dependency-upgrades.md` (or the repo's equivalent),
reconciling resolved entries on every upgrade and linking PRs for history. Keep
`README.md` and `AGENTS.md` concise without run journals or inventories.
