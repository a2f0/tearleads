---
name: cross-agent-review
description: Review committed branch or PR diffs with an independent Antigravity CLI (agy), Claude Code, Codex, or OpenCode reviewer and repair actionable findings when requested. Use for independent code review passes or pre-merge review gates; not for opening or merging PRs without authorization or domain audits such as seo-optimization, app-store-readiness, or audit-trails.
---

# Cross-Agent Review

Use the installed `agent-tool` executable. Read the repository's `AGENTS.md`,
`REVIEW.md` (when present), and `agent-tool.json`. Keep project validation
commands and release rules in the repository; do not assume Bun, a workspace
layout, or particular CI job names.

## Select reviewer

Choose only among enabled reviewers. The user turns reviewers off for every
repository on the machine with `review.disabled` (and optionally orders them
with `review.order`) in agent-tool's user config, for example while a
subscription lapses. `agent-tool doctor` reports the file as
`reviewers.userConfig` (by default `~/.config/agent-tool/config.json`) and lists
`reviewers.enabled`, `reviewers.order`, and active `reviewers.cooldowns`;
`agent-tool review` refuses a disabled reviewer. Never try or fall back to a
disabled reviewer, and change that file only when the user asks. When the user
requests a disabled reviewer, say so and name the file.

Select an independent reviewer on a different model/provider from the author
when possible, not merely a different CLI: Hermes, OpenCode, and `agy` can share
models with another harness. Pass `--model <id>` on `agent-tool review` to
override `review.<harness>Model` for one invocation without modifying
`agent-tool.json` (especially useful for `agy` and `opencode`).

Prefer `claude`, `codex`, or `opencode` for wide cross-file caller or reference
checks when available: `agy` permits only `read_file` on the snapshot (no grep
or glob). Hermes can coordinate this skill but is not a `review` adapter. Honor
a requested reviewer, model, or effort (`low`, `medium`, `high`, `xhigh`, or
`max`). Run `agent-tool doctor` once before choosing, and again if CLI
compatibility is uncertain.

If a CLI is unavailable, out of credits, or returns an unusable review, fall
back to another enabled independent provider and disclose the fallback. Use
`agent-tool review auto` (or `agent-tool review <primary> --fallback`) so
quota, auth, availability, and service failures automatically fall back on the
same pinned snapshot while skipping cooling-down and self reviewers, or pass
`--fallback <r1,r2>` for an explicit fallback chain. Never silently convert a
failed review into `CLEAN` or call an in-session review independent.

## Prepare and run review

For a coordinated GitHub review, run `agent-tool repo context --fetch` first. It
resolves and fetches the PR's owning base (which can differ from `origin`) and
returns `clean`, `baseBranch`, `fetchedBaseOid`, and `headOid`. Commit intended
edits before reviewing (`clean: true`) — `agent-tool review` inspects raw
committed files and excludes worktree edits — record exact base and `HEAD` OIDs,
and do not move `HEAD` while the review runs.

Pin the fetched base from that JSON output and invoke the reviewer directly:

```sh
AGENT_TOOL_REVIEW_BASE_REF=<baseBranch> \
AGENT_TOOL_REVIEW_BASE_OID=<fetchedBaseOid> \
  agent-tool review <agy|claude|codex|opencode> [effort] [--model <id>] [--context-file <file>] [--since-review <prev-head>]

# Or with automatic selection / single-snapshot fallback (incompatible with --model):
AGENT_TOOL_REVIEW_BASE_REF=<baseBranch> \
AGENT_TOOL_REVIEW_BASE_OID=<fetchedBaseOid> \
  agent-tool review auto [effort] [--exclude <r1,r2>] [--ignore-cooldown] [--context-file <file>] [--since-review <prev-head>]
AGENT_TOOL_REVIEW_BASE_REF=<baseBranch> \
AGENT_TOOL_REVIEW_BASE_OID=<fetchedBaseOid> \
  agent-tool review <agy|claude|codex|opencode> [effort] --fallback [r1,r2] [--exclude <r1,r2>] [--ignore-cooldown] [--context-file <file>] [--since-review <prev-head>]
```

`AGENT_TOOL_REVIEW_BASE_REF` is the branch name such as `main`, never a
remote-tracking ref like `origin/main`. For a local or non-GitHub repository,
omit those env vars and pass `--base <commit-or-ref>` instead. For follow-up
repair rounds, pass `--since-review <prev-head>` (a strict ancestor of `HEAD`)
to highlight changes since the last review alongside the full PR diff, and
optionally `--context-file <file>` (a regular, non-gitignored, non-secret UTF-8
file inside the repository, with no symlinks along its path, up to 64 KiB; use
an existing tracked file, or create a temporary non-ignored file just before the
review and remove it before `pr preflight`/`pr merge`) to attach bounded
untrusted review context.

Keep `agent-tool review` direct (never wrap it in `agent-tool run`): it saves
reviewer stderr in a private log, emits one compact JSON `review-receipt` line
on stderr per attempted reviewer (read the last receipt when fallback ran), and
prints the complete review to stdout. Never hide, truncate, or
substitute a receipt for findings and the final verdict. A zero exit means a
complete review was returned, not that it is non-blocking. Read the findings and
final `VERDICT: BLOCKER|MAJOR|MINOR|SUGGESTION|CLEAN` (`[P0]`/`[P1]` map to
`BLOCKER`/`MAJOR`; `[P2]`/`[P3]` map to `MINOR`/`SUGGESTION`). Observations
under `Upstream (agent-tool):` cover generated files, carry no severity, and do
not block; report them for `agent-tool` instead of editing those files.

## Triage and repair

For report-only requests, report findings without changing files or history.
When repairs are authorized, verify each finding against actual code, tests, and
contracts before editing:

- **`BLOCKER` and `MAJOR`**: require repair unless demonstrably invalid or
  settled by an explicit contract or user decision; if declined, record the
  evidence and rationale in the report or PR body rather than silently ignoring
  them.
- **`MINOR` and `SUGGESTION`**: optional judgment calls; if declined, record the
  rationale concisely.

Validate repairs with the repository's relevant checks before committing,
running noisy commands through
`agent-tool run --label <check> -- <command> [args...]` and inspecting logs with
`agent-tool logs <log>`. Run `agent-tool teardown` after repair validation
checks when they may have started background processes. Commit only intended
repairs while preserving unrelated work, then review the new `HEAD`; a repaired
commit is unreviewed until the next review completes.

Convergence guard: if a stateless reviewer repeats an already-decided tradeoff
or oscillates across rounds without new concrete evidence, stop and escalate or
record the impasse rather than looping indefinitely.

## Carry and report

Before reporting success, confirm `HEAD` still matches the reviewed commit and
that any existing PR points to that same commit. If the base moved after a prior
non-blocking/clean review (no unresolved `BLOCKER` or `MAJOR`),
`agent-tool review carry <reviewed-head> <new-head>` preserves that review only
when the new `HEAD` solely integrated the base and prepared versions and the
command exits 0 with `ok: true`. When carried, update the recorded
`reviewed-base` to the newly integrated base OID for `pr preflight`, and report
the review as carried with both heads and the JSON output. Otherwise review the
new `HEAD` again.

Report reviewer, model and effort, exact base and `HEAD` OIDs, verdict,
remaining or declined findings with rationale, validation, teardown result, and
repairs performed. Do not copy review round counts or verdicts into PR bodies
by hand: `agent-tool pr open` and `agent-tool pr merge` maintain the structured
review summary block automatically from the local review ledger. This skill
does not authorize pushing, opening a PR, or merging unless the user requested
that work.
