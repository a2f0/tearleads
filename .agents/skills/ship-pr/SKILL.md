---
name: ship-pr
description: Complete an authorized commit, independent review, repair, PR, CI, and squash-merge workflow for a GitHub repository.
---

# Ship PR

Use the installed `agent-tool`. Read repository guidance (`AGENTS.md`,
`agent-tool.json`) first; validation, versioning, package management, and hooks
stay project concerns. Preserve unrelated edits and honor requested stopping
points (open-PR only, report-only review, keep-branch).

Run noisy setup, tests, builds, and hook-running Git commands through
`agent-tool run --label <check> -- <command>` and inspect bounded tails with
`agent-tool logs <log>`; run decision-driving commands (`versions prepare`,
`review`, `repo base-health`, `pr preflight`) directly. Start long-running
servers with `agent-tool proc start --label <name> -- <command>`.

1. **Base health**: run `agent-tool repo base-health` (add `--branch <base>` if
   non-default). `green`, `pending`, and `no-ci` need no repair (report `no-ci`).
   If `red`, read failing logs (`gh run view <run-id> --log-failed` via
   `agent-tool run`) against `breakingRange`. Fix broken combined logic with a
   regression test or remove test flakiness; rerun only proven external/infra
   failures (never retry until green, skip, or loosen assertions). Skip if
   `openRepairs` already tracks it; otherwise ship a repair PR naming the failing
   run ahead of your work (or as a separate commit when touching the same code).
   An unrelated change need not stop unless validation requires the repair;
   reverting a breaking merge is allowed if the fix is large and blocks release,
   naming a follow-up.
2. **Branch & targeted validation**: create the branch from a clean checkout via
   `agent-tool branch create <branch> --base <base> --remote <remote>`. Validate
   before pushing with the repository's push gate and tests targeting the changed
   code (CI runs the full suite and is the authority). Commit only intended files.
3. **Integrate, version, & review**: run `agent-tool repo context --fetch` to
   resolve the PR's base repo/branch (or default branch) and exact `fetchedBaseOid`.
   Integrate that base without losing work. When versions are managed, run
   `agent-tool versions prepare <fetchedBaseOid>` after every integration or
   repair (`versions resolve-conflicts` resolves version-only conflicts). Review
   committed `HEAD` via [cross-agent-review](../cross-agent-review/SKILL.md);
   repair `BLOCKER`/`MAJOR` findings and re-review every changed `HEAD`. After a
   clean review, a new `HEAD` that only integrated the base and prepared versions
   keeps its review only when `agent-tool review carry <reviewed-head> <new-head>`
   exits 0 with `ok: true` (report the carried heads and JSON).
4. **Push & open PR**: push via `agent-tool branch push <reviewed-head> --remote
   <remote>` through normal hooks (re-review if a hook altered `HEAD`). If the
   `binaries` guard refuses a path, stop and ask the user: only add paths to
   `binaries.allow` in a dedicated PR when the user names them. Write the PR body
   to a temp file describing resulting behavior and validation; when package
   manifests changed, run `agent-tool dependencies diff --base <base-oid>` and
   list every `newPackages` entry (manifest and version). Never write review
   round counts or verdicts by hand (`pr open` appends the ledger block and
   `pr merge` refreshes it). Open with:
   ```sh
   agent-tool pr open '<title>' --body-file /path/to/pr-body.txt
   ```
   (Omitting `<title>` uses the latest commit subject; title must satisfy
   `agent-tool.json`.)
5. **Feedback, CI, preflight, & squash-merge**: give review bots time, then read
   threads with `agent-tool pr threads list`. Fix valid findings, reply with
   `pr threads reply <comment-id> --body-file <file>`, resolve only fully
   addressed threads (`pr threads resolve <thread-id>`), and validate, commit,
   review, and push repairs. Wait for CI with
   `agent-tool pr checks --wait --head <reviewed-head>` (read failures with
   `agent-tool pr logs --head <reviewed-head>`). A moved base (`behind: true`)
   needs integration only on conflicts, stale `versions check`, or
   `merge.requireStrictBaseFreshness` (cancel stale runs first via
   `agent-tool pr cancel-runs --head <reviewed-head>`). Run
   `agent-tool pr preflight <reviewed-head> <base-branch> <reviewed-base>`, then
   squash-merge the exact reviewed commit (subject-only squash with atomic
   `expectedHeadOid`):
   ```sh
   agent-tool pr merge '<title>' <reviewed-head> <base-branch>
   ```
   Confirm GitHub reports `MERGED` before any cleanup; preserve the branch on
   failure or uncertain mutation.
6. **Cleanup**: follow [reset](../reset/SKILL.md) — run
   `agent-tool repo cleanup <PR-number> <reviewed-head> --apply` (or the
   worktree exception flow in `reset` if an ephemeral worktree holds the branch;
   pass `--keep-branch` if requested), never raw `git branch -D` or
   `git push --delete`. Re-apply documented dependency/hook setup if needed.
7. **Publish / deploy verification**: for npm packages, run
   `agent-tool release verify <package> <version> <merge-oid> --workflow <publish-workflow>`
   (allowing registry propagation; a version collision needs a follow-up bump PR).
   For deployed branches, verify the live deployment and checks; report deploy
   failures separately from merge success.
8. **Post-merge base health**: run
   `agent-tool repo base-health --wait --expect-tip <merge-oid>` (with `--branch`
   if non-default). Re-run if still `pending`; stop and report on `no-ci` or
   path-filtered skips. Fix any resulting failure forward before finishing.

## Abandoning superseded work

If the change is superseded or withdrawn (yield to an open PR only when it is
lower-numbered than yours or yours has none; ask if unclear), write the reason
(`Superseded by #<number>`) to a file, preview then run
`agent-tool branch abandon <branch> <head> --body-file <file> --apply`. Use
`agent-tool branch prune` (with `--apply` only on request) for stale merged/closed
remote branches.

## Teardown and report

Before finishing, run `agent-tool teardown` in every touched repository, stop
what this session started (`teardown --apply`, `proc stop`), and prune any
ephemeral checkouts created by this session per [reset](../reset/SKILL.md).
Never infer a clean review from exit 0 or weaken CI policy. Report PR link,
merge commit, review verdict, validation, base health (start and end), teardown
result, and local branch / ephemeral checkout disposition.
