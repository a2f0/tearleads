---
name: cross-agent-review
description: Review committed branch or PR diffs with an independent agy, claude, codex, or opencode reviewer and repair actionable findings when requested.
---

# Cross-Agent Review

Use the installed `agent-tool`. Read the repository's `AGENTS.md`, `REVIEW.md`
(if present), and `agent-tool.json`. Keep validation commands and release rules
in the repository rather than assuming a package manager or CI job names.

## Select reviewer

Run `agent-tool doctor` once to inspect `reviewers.enabled`, `reviewers.order`,
`reviewers.cooldowns`, and `reviewers.userConfig` (`~/.config/agent-tool/config.json`).
Choose only enabled reviewers; never try or fall back to a disabled reviewer or
edit user config unless asked (report if the user asked for a disabled reviewer).

Pick an independent reviewer on a different model/provider from the author (not
just a different CLI; `--model <id>` overrides `review.<harness>Model` for one
run). Prefer `claude`, `codex`, or `opencode` for cross-file reference checks
(`agy` allows only `read_file`, no grep/glob). Hermes coordinates this skill but
is not a `review` adapter. Honor requested reviewer, model, or effort (`low`,
`medium`, `high`, `xhigh`, `max`).

Use `agent-tool review auto [effort]` or `agent-tool review <primary> [effort]
--fallback [r1,r2]` so quota, auth, availability, and service failures fall back
automatically on the same pinned snapshot while skipping cooling-down and self
reviewers. Disclose any fallback; never convert a failed review into `CLEAN` or
call an in-session review independent.

## Prepare and run review

Commit intended edits first (`clean: true` — `review` inspects raw committed
files and ignores worktree edits), run `agent-tool repo context --fetch`, and
record exact base and `HEAD` OIDs. Do not move `HEAD` while the review runs.

Invoke `review` directly (never wrap in `agent-tool run`):

```sh
AGENT_TOOL_REVIEW_BASE_REF=<baseBranch> AGENT_TOOL_REVIEW_BASE_OID=<fetchedBaseOid> \
  agent-tool review <agy|claude|codex|opencode> [effort] [--model <id>] [--context-file <file>] [--since-review <prev-head>]

# Automatic selection or single-snapshot fallback (incompatible with --model):
AGENT_TOOL_REVIEW_BASE_REF=<baseBranch> AGENT_TOOL_REVIEW_BASE_OID=<fetchedBaseOid> \
  agent-tool review auto [effort] [--exclude <r1,r2>] [--ignore-cooldown] [--context-file <file>] [--since-review <prev-head>]
AGENT_TOOL_REVIEW_BASE_REF=<baseBranch> AGENT_TOOL_REVIEW_BASE_OID=<fetchedBaseOid> \
  agent-tool review <primary> [effort] --fallback [r1,r2] [--exclude <r1,r2>] [--ignore-cooldown] [--context-file <file>] [--since-review <prev-head>]
```

- `AGENT_TOOL_REVIEW_BASE_REF` is the bare branch name (`main`, never
  `origin/main`). For local/non-GitHub repos, omit the env vars and pass
  `--base <ref>`.
- Pass `--since-review <prev-head>` on repair rounds to show incremental changes
  alongside the full PR diff, and optionally `--context-file <file>` (remove any
  temp context file before `pr preflight`/`pr merge`).
- Read the full findings and trailing `VERDICT: BLOCKER|MAJOR|MINOR|SUGGESTION|CLEAN`
  (`P0`/`P1` → `BLOCKER`/`MAJOR`; `P2`/`P3` → `MINOR`/`SUGGESTION`) plus the last
  stderr `review-receipt`. Exit 0 means a review returned, not that it passed.
  `Upstream (agent-tool):` notes cover generated files and do not block.

## Triage, repair, and carry

For report-only requests, change nothing. When repairs are authorized, verify
each finding against code, tests, and contracts:

- **`BLOCKER` / `MAJOR`**: repair unless demonstrably invalid or settled by
  explicit contract/user decision; record evidence and rationale for any declined
  item.
- **`MINOR` / `SUGGESTION`**: optional judgment calls; note declined rationales.

Validate repairs via `agent-tool run` + `agent-tool logs` (run `agent-tool teardown`
if validation started background processes), commit only intended fixes, and
re-review the new `HEAD`. Stop and escalate rather than looping if a stateless
reviewer oscillates or repeats an already-decided tradeoff without new evidence.

If the base moved after a non-blocking/clean review, `agent-tool review carry
<reviewed-head> <new-head>` preserves that review only when the new `HEAD` solely
integrated the base and prepared versions and exits 0 with `ok: true` (update
`reviewed-base` to the newly integrated base OID and report both heads + JSON);
otherwise re-review the new `HEAD`.

## Report

Confirm `HEAD` matches the reviewed commit and any PR tip. Report reviewer,
model/effort, base and `HEAD` OIDs, verdict, repairs, declined findings with
rationale, validation, and teardown result. Never hand-write review tables into
PR bodies (`pr open`/`pr merge` maintain them from the ledger). This skill does
not by itself authorize pushing, opening a PR, or merging.
