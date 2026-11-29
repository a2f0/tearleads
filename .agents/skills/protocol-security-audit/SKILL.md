---
name: protocol-security-audit
description: Audit the client-sdk ↔ API trust boundary and end-to-end data integrity in all directions (an honest client detects a dishonest API; an honest API detects a dishonest or misconfigured client; storage, concurrency, recovery, and local caches preserve committed state) with slice-by-slice auditing, independent probe verification, read-only TLA+ model auditing and recommendations, and a GitHub issue report. Use for a requested protocol security, sync-integrity, or data-integrity audit, not a single-diff review.
---

# Protocol Security Audit

Audit the Tearleads protocol boundary and data-integrity guarantees across
`packages/client-sdk`, `packages/api`, `packages/crypto`, `packages/validators`,
`packages/api-client`, `packages/sqlite-worker`, and the backup paths in
`packages/app`, against three invariants:

- **A. An honest client detects a dishonest API.** Server data that drives
  decryption, recipient wrapping, signing, local deletion or overwrite,
  checkpoint advancement, or authorization is verified against signed
  artifacts, pinned identities, and local checkpoints.
- **B. An honest API detects a dishonest or misconfigured client.** The API
  rejects submissions that are unauthorized, malformed, or that honest clients
  would later refuse.
- **C. Data integrity holds across storage, concurrency, recovery, and local
  caches.** Committed state is never silently dropped, duplicated, corrupted,
  wedged, or left split-brained by failed or timed-out transactions, cross-tab
  or concurrent process races, backup/restore, purge/reset/recreate, cache
  poisoning, missing realtime invalidation hints, or unhandled state-machine
  refusals.

A **parity** gap, where the API accepts what honest client verifiers refuse,
breaks invariants A and B at once and violates the no-brick invariant. Parity
gaps and silent data-integrity corruption have produced the most severe past
findings, so hunt for them first.

The three invariants, parity definition, bug-class checklist, no-brick rule,
and severity rubric are shared across both `.agents/skills/protocol-security-audit`
(Codex, Antigravity, OpenCode, Hermes) and `.claude/skills/protocol-security-audit`
(Claude Code, which adds a Claude-specific batching policy).

The deliverable is a verified findings report, including an audit of the
existing TLA+ models and recommendations to fix or augment them, and a GitHub
issue. An audit request authorizes read-only analysis, existing checks, and
scratch probes outside the checkout. **Do not implement TLA+ updates as part
of the audit.** This includes models, configurations, negative controls, trace
fixtures, registries, and model documentation. Put proposed changes in the
report; implementation requires a separate follow-up task. Do not create or
commit an audit implementation branch, apply production fixes, push, or open
PRs as part of the audit. The repository is public: confirm before creating
the issue unless the user already asked for one, and say that it discloses
exploitable paths.

Before any audit work, start the
[usage receipt](../../../docs/developer/audits/audit-usage-receipts.md#start-and-checkpoint).
Every published report includes it, even when counters are unavailable.

## Arguments

- Optional focus: slice names from
  [`references/auditor-brief.md`](references/auditor-brief.md) or a subsystem.
  Defaults to every slice.
- Optional extra exclusions, such as issue numbers or finding classes.
- Optional revision. Defaults to `HEAD` of the fast-forwarded default branch.

## Rules every finding is judged against

- **No bricked device.** A client refusal is acceptable only for data an honest
  server can never produce: bad signatures, forks, rollbacks below the device's
  own checkpoint, or citations regressing below signed history. No device's
  ability to read or write may depend on another device's cache or write.
  Every suggested fix carries an explicit no-brick check. Prefer server-side
  enforcement at commit.
- **Default out of scope:** equivocation and split view; cold-start rollback on
  a device with no checkpoint; first-sight (`observed`) identities without an
  independent anchor or authenticated Members chain; false bindings vouched for
  by trusted administrators; key transparency,
  witnesses, and semantic currentness (#2186 or its successor); pure
  availability or withholding; DoS and rate limits; residuals that
  `docs/security-guarantees/` already accepts.
- **Documentation is a claim.** Anything `docs/security-guarantees/` promises
  that the code does not implement is a finding.
- Pin-conflict bypasses and Members-chain admission without a `self`/`link`
  anchor remain in scope; chain admission does not upgrade pin provenance.

## 1. Establish the baseline

Run noisy builds, checks, and probes through `agent-tool run -- <command>`.
Use the checkout's `node_modules/.bin/agent-tool`; from a package directory,
invoke that binary by its absolute path to preserve the probe's working
directory. Its logs live under the system temp directory, so copy every log the
report or receipt cites into the durable audit directory (step 2) before
checkpointing or exiting, and inspect bounded excerpts with
`bun run agent:logs <path>` instead of loading successful logs.

1. Record the audited revision with `git rev-parse HEAD` and note any dirty
   paths. Audit committed code only.
2. Create a scratch directory outside the checkout with
   `mktemp -d "${TMPDIR:-/tmp}/tearleads-audit.XXXXXX"` for notes, probes, and
   the issue draft. Save usage snapshots after each slice and retain the
   ledger, evidence, and issue/receipt URLs in durable private notes before
   interruption or exit; scratch cleanup must not discard receipt evidence.
3. Start the existing formal checks from
   [`references/formal-models.md`](references/formal-models.md), logging to
   the scratch directory. Run them in the background if the session supports
   it; otherwise run them now, before the slices, so their results are ready
   for verification.
4. If `packages/client-sdk/dist` is older than the SDK source, rebuild it once
   with `bun run agent:run -- bun run --filter='@tearleads/client-sdk' build`.
   `packages/api`
   resolves the SDK from `dist`, so API probes otherwise test stale code. Do
   not rebuild it again mid-audit while other probes may be running.
5. Read `docs/security-guarantees/`, `formal/README.md`, and the model index
   `formal/models.md` in full.
6. Build the known-issues list so slices do not re-report fixed work:
   - prior audit issues and their follow-ups, with each finding's fix PR
     (`gh issue list --state all --search "audit in:title"`, plus #2158 and
     #2266). Read the closing comments too;
   - the "Not in scope" or follow-up sections of each fix PR
     (`gh pr view <n>`), where carried-forward items are recorded;
   - security commits since the last audit, from
     `git log --since=<last audit> --oneline` filtered for keying, verify,
     signature, checkpoint, projection, grant, wrap, purge, and incident. Treat
     these as the least-reviewed code and examine them first.

   A known item is reported again only as a regression or a bypass. Lists
   copied from memory or an earlier brief go stale: before handing one to
   auditors, check each item against its fix PR or issue state
   (`gh api repos/{owner}/{repo}/issues/<n> --jq '.state'`, which covers PRs
   too) and list it as open only when that check says so.
7. Size the surface with non-test TypeScript line counts per directory, so
   slices stay balanced. Split an oversized slice rather than skimming it; the
   brief splits `sync` into `sync-placement` and `sync-runtime` by default.

## 2. Work through the slices

If the active agent harness (Antigravity, Codex, OpenCode, or another
multi-agent runtime) can spawn parallel read-only subagents, dispatch one
read-only subagent per slice in parallel. Each prompt is the shared brief from
[`references/auditor-brief.md`](references/auditor-brief.md) with its
placeholders filled, followed by that slice's section. Verify each report as it
arrives (step 3) instead of waiting for all of them. Keep durable audit notes,
probes, and reports outside the repository checkout (for example, in the
harness's private artifact/scratch directory or a `mktemp -d` folder).

When the harness caps children or runs them synchronously (Hermes one-shot
`hermes -z` allows two delegate children per run through
`delegation.oneshot_max_children` and returns each `delegate_task` only when
it finishes), have the launcher raise the cap, or group slices per child. Record
each grouping in the report's coverage as reduced depth for those slices; one
child covering several slices is not one auditor per slice.

Otherwise, audit the slices yourself one at a time. Apply the brief to that
slice's scope only, write its findings to `<scratch>/slice-<name>.md`, and
start the next slice from those notes rather than from memory, so earlier
slices do not crowd out later ones. Report which slices ran and which were
skipped; never skip one silently.

## 3. Verify every finding

Slice findings over-report and mislabel reachability. Nothing reaches the
report without a second look.

- Work High and parity findings first.
- Re-read the cited code on the real production call path. Confirm option
  defaults at the call site, not only in the helper; an omitted option such as
  `authorizationMembership` silently takes the verifier's default.
- Decide honest reachability from the honest client's own flow. A server-side
  guard gap is reachable by honest use only if the SDK never avoids it. For
  example, the SDK delete path does not revoke grants first.
- Prefer a runtime probe. Write it in the scratch directory, import repository
  modules by absolute path, `cd` into the owning package directory, and run
  `<repo-root>/node_modules/.bin/agent-tool run -- bun test <absolute path>`
  so workspace imports and package-local `bunfig.toml` preloads (such as PGlite
  schema setup in `packages/api`) resolve cleanly. Avoid `bun --cwd <pkg> test`
  for single-file probes when that invokes the package's full `"test"` script.
  Reuse the `packages/crypto/src/keying/**/*.testFixtures.ts` modules and
  `packages/client-sdk/test/helpers/`. Never add probe files to the checkout.
  Read what a probe asserts: one that calls a helper directly proves less than
  one that drives the production handler.
- Run API probes with `API_DATABASE=memory` (PGlite, Postgres semantics). The
  sqlite backend hides uuid lowercasing and text normalization. For parity,
  the strongest evidence is a probe from `packages/api` that commits through
  real routes and feeds the served projection to the real SDK verifier.
- Build long chains or deep trees with fixtures rather than routes when a probe
  needs thousands of commits; route-driven cost grows with history.
- Generalize each confirmed root cause. Search sibling artifact types and twin
  paths (principal state, access event, write header; document and blob
  stores; container and document verifiers). A second instance often has a
  worse impact than the first.
- Merge findings from different slices that share a root cause, and keep the
  strongest impact analysis. Expect several: api-writes overlaps every
  API-side slice, and sync overlaps identity and documents.
- Drop findings that are documented residuals, unreachable, or fixable only by
  a refusal that would brick a device. Say why in the coverage section.

Label each surviving finding:

| Label | Meaning |
| --- | --- |
| Probed | Reproduced by a runtime probe against repository code |
| Verified | Production call path independently re-read and confirmed |
| Traced | One slice's trace only; never presented as confirmed |

Severity:

- **High:** permanent lockout or silent corruption/loss of committed shared or
  local data reachable by honest use or by any single writer, cross-tab or
  transaction split-brain, or a key wrapped for an unauthorized recipient.
- **Medium:** scoped data loss, silent drop or sync wedge under concurrency or
  recovery, confidentiality steering or cache poisoning that needs a malicious
  server, or lockout with a narrow trigger.
- **Low:** metadata or sibling-identifier leaks, incident-ledger integrity, or
  attacks that need a malicious server plus a colluding member.

A key wrapped for an unauthorized recipient is High even when it needs only a
malicious server, as in #2158. It drops to Low when a colluding member must
also act. Medium steering means choosing where a write lands without a key
reaching an unauthorized party.

## 4. Audit the TLA+ models and recommend changes

Audit the existing formal models without modifying them. Follow
[`references/formal-models.md`](references/formal-models.md):

1. Review the relevant models, configurations, negative controls, and
   production mappings for incorrect assumptions, missing behaviors, and gaps
   in the properties they check, even if no production finding requires a
   model change.
2. Classify every verified finding as model-shaped or not, with a reason.
3. For each model-shaped finding, report the existing coverage and recommend
   the module, rule or parameter, property, configurations, negative controls,
   and trace coverage that should be fixed or added in a follow-up task.
4. Run relevant existing formal checks without changing their inputs. Capture
   results and available counterexamples; if a finding needs new model work
   to reproduce, record that limitation and the proposed validation instead.

A finding that is not model-shaped still names the regression test (unit,
property, or parity test) that would have caught it. Recommendations are not
implemented or model-checked fixes; label their validation status explicitly.

## 5. Report

Before publishing, save usage in durable private notes and follow
[receipt publication](../../../docs/developer/audits/audit-usage-receipts.md#publish-and-reconcile).
Include the receipt in the issue body and verify the exact readback; keep the
issue and receipt URLs in those durable notes.

1. Print a summary grouped by invariant (Parity, A, B, C) and ranked by
   severity. Give each finding its label, a one-line mechanism, `file:line`,
   and TLA+ status. End with what looked sound and the recommended fix order.
2. Draft the issue from
   [`references/issue-template.md`](references/issue-template.md) in the
   scratch directory. After confirmation, or if the user asked for an issue,
   create it with `gh issue create --label bug --title "<title>" --body-file <path>`.
3. Include actionable TLA+ follow-up recommendations and their validation
   gaps. State that no production or formal-model fixes were implemented as
   part of the audit.
4. Include the audited revision, the issue number, the verification labels, and
   the fix status in the final summary, so the next audit's known-issues list
   can start there.
