# Static-analysis maintenance

Run `bun run check:fast` for the repository's analysis gates. The
`bun run test:static-analysis` fixtures exercise Git snapshot selection,
baseline validation, shell-script discovery, the [audit usage
receipt](audits/audit-usage-receipts.md) examples and skill links, and the
[combined efficiency audit](audits/combined-efficiency-audits.md) links and
harness-copy parity of the two efficiency-audit skills, and Turbo cache keys and
CI shard policy. Some fixtures start nested processes: the Turbo cache fixtures
run `turbo --dry-run`, and the [timed-shard
fixture](audits/test-optimization.md#balance-shards-by-measured-time) runs
`bun test --shard --timings` 18 times over a scratch package. They also run in
`check:fast`.

## CI and the push gate

[CI's](ci-merge-gate.md) `Lint` and
[`lint-static`](../../.github/workflows/lint-static.yml) split `check:fast`
([`scripts/checks/fastChecks.sh`](../../scripts/checks/fastChecks.sh)) via
`CI_FAST_CHECKS_PART` (`workspace` in `Lint`; `static` in `lint-static`, which
starts without `core-wasm`, Node, Ruby, or `oasdiff`). Add tool-dependent checks
to `workspace` and standalone ones to `static`. CI defers TLC to `Protocol
models (...)` and soft-reset fixtures to `Build and test`.

The pre-push hook is agent-tool's push gate. The tracked
[`pre-push`](../../scripts/git/hooks/pre-push) is the exact output of
`bun run agent-tool push-gate hook`; do not edit it. It runs agent-tool's
built-in guards first: installed hooks, managed skills and permissions, the
names of the branches a push creates or updates, commit signatures and
`Co-authored-by` trailers, and binary files, over exactly the commits the push
adds. It then runs the steps that the `pushGate` section of
[`agent-tool.json`](../../agent-tool.json) declares, in order, stopping at the
first failure: the quick static checks from `check:fast` (Biome formatting and
lint, the TypeScript check of [`scripts/`](../../scripts/) and root configs
(`typecheck:tools`), Knip, file names, skill placeholders, Python usage,
package assertions, canonical ordering, OpenAPI generation and compatibility,
API migration history, formal maps, infrastructure parity, Ruby, ShellCheck,
Markdown, and document links), a source-shape check of each pushed range
([`lintPushedSourceShape.ts`](../../scripts/checks/lintPushedSourceShape.ts),
which reads the push data agent-tool gives each step), and the
[duplication ratchet](#duplication-ratchet). A step finishes in
seconds without building anything; `bun run agent-tool push-gate check` fails
on a step that reaches a test runner, a build, or a dependency install, and on
a hook that differs from the canonical one. Tests, the workspace TypeScript
build (which needs a fresh SDK build), the SDK-backed promise lint, protocol
models and projections, browser tests, and Terraform run in CI only. So does
`lint:architecture`, which parses and resolves every workspace module with
dependency-cruiser and takes about 22 s. Its graph rules (cycles, orphans,
reachability, subsystem coverage) depend on files a push leaves unchanged, and a
cache keyed on its inputs would miss on almost every push, since each one
carries new source or manifests. CI's required `Lint` job runs it through
`check:fast`; run it yourself after import changes, with
[Node on `PATH`](verification.md#typescript-compiler). Every check the gate runs
also runs in `check:fast`, which
[`pushGate.test.ts`](../../scripts/checks/staticAnalysis/pushGate.test.ts)
asserts. Each push leaves a report with per-step durations in
`bun run agent-tool runs list`, and the gate warns when it takes longer than
`pushGate.budgetSeconds`; move a step that grows past it to CI.

The branch guard reads the pushed refs, not the checked-out branch, so
`git push origin HEAD:<name>` and detached pushes are covered while deletions
and tags are skipped. Hooks act only in a clone where
[`install-hooks.sh`](../../scripts/git/install-hooks.sh) or `bun install` put
them, so CI's `Lint` job checks every pull request's branch name as well.
Detached pre-commit checks skip only branch naming; the file, source-shape,
binary, and staged-content checks still run.

The gate's OpenAPI, Ruby, and ShellCheck steps need the
[mise-pinned oasdiff, Ruby, and ShellCheck tools](verification.md#pinned-tools),
plus a fetched `origin/main` (or an explicit `OPENAPI_BASE_REF`); `check:fast`
also needs Java and TLA+.

`sh scripts/git/install-hooks.sh` installs the tracked hooks declared in
[`agent-tool.json`](../../agent-tool.json) through
`agent-tool hooks install --apply`. The root `postinstall`,
[`scripts/git/postinstall.ts`](../../scripts/git/postinstall.ts), does the same
after `bun install` outside CI when none of the hooks are installed yet, so a
fresh clone gets the push gate without a separate step. It never replaces
installed hooks, which may come from a newer branch: when they differ from the
branch's, or an unmanaged or edited hook blocks the install, it warns and
leaves them as they are. On an existing checkout, first compare the installed
hooks with [`scripts/git/hooks`](../../scripts/git/hooks/), then run
`sh scripts/git/install-hooks.sh --adopt` once to migrate the inspected hooks.
The installer backs up replacements, records ownership, preserves unrelated
hooks, and refuses later local edits. `bun run agent-tool hooks check` detects
missing, edited, or stale copies. The installer honors repository/worktree
`core.hooksPath`; linked worktrees share the common Git directory by default.

`ship-pr` refreshes hooks through `reset` after a successful merge and
fast-forward. The push gate refuses a stale installed copy; update the branch
from its base before reinstalling. Installing from an older branch can restore
a hook that predates the guard.

Branch names, commit trust, and binary checks use agent-tool's shared
implementation with the policy in [`agent-tool.json`](../../agent-tool.json).
Commit trust requires a present signature and rejects coauthor trailers on
commits the push adds: those the new tip reaches that no commit the
destination already advertises reaches. Commit messages retain the full pinned
commitlint rules; the committed message is authoritative for the push gate's
trailer check after Git's cleanup.

OpenAPI compatibility exceptions expire when the comparison base contains the
new contract. Remove their entries from `openApiCompatibilityErrors.ignore` in
[`scripts/checks`](../../scripts/checks/) (present only while an exception is
active) at that point; an unused exception deliberately fails both gates.

## Harness permissions

`bun run agents:sync` installs the managed skills and then runs
`agent-tool permissions install --apply`, which writes Claude Code rules to
[`.claude/settings.json`](../../.claude/settings.json) and Codex rules to
[`.codex/rules/agent-tool.rules`](../../.codex/rules/agent-tool.rules) and
records what it owns in
[`.agent-tool-permissions.json`](../../.agent-tool-permissions.json). Both allow
routine agent-tool commands, including post-merge `repo cleanup --apply`, which
deletes the shipped local and remote feature branch only for a confirmed merged
PR and never a default or exempt branch. Merges, dependency additions,
publishing, and permission changes get no generated rule in either harness, so
they follow each user's chosen approval and sandbox policies; the agent-tool
[permissions guide](https://github.com/a2f0/agent-tool/blob/4fb7feda9278877677fc532542cb505a4d4f3129/docs/permissions.md)
lists every class. Cleanup is grouped as `share`; applied teardown and skill or
hook installs are `local`. These labels do not change the effective rules or
runtime guards. The files are generated: do not edit or reformat them, and rerun
`agents:sync` after changing the agent-tool pin or
[`agent-tool.json`](../../agent-tool.json). `bun run agents:check` runs
`permissions check` after `skills check`, so `check:fast` and CI's `Lint` job
fail when the rules are missing, edited, or stale, and so does the push gate's
built-in guard.

Generated Codex rules contain no `prompt` decisions so an authorized `ship-pr`
request can finish in `never` approval mode with `danger-full-access`. An
explicit `prompt` rule rejects the command in that mode. In `on-request` mode,
commands the sandbox permits can also run without a prompt. Consequential
commands receive no new allow rules; user and managed restrictions still apply.
User authorization, required CI, and the reviewed-commit merge checks remain
required. The separate repository-owned
[rules file](../../.codex/rules/tearleads.rules) forbids direct `gh pr merge`,
`npm publish`, and `bun publish`. Merges use the guarded helper required by
[`AGENTS.md`](../../AGENTS.md#agent-tooling-and-shipping); packages publish
through CI after a reviewed merge. These restrictions apply in every Codex mode.

Codex loads rules when a session starts. Users who want mandatory prompts for
other commands can keep their own rules in their user configuration,
with an approval mode that can ask; see the upstream permissions guide above.
The installer preserves separate user rule files and refuses to overwrite
locally edited managed rules.

`permissions.executables` in [`agent-tool.json`](../../agent-tool.json)
classifies the installed CLIs this repository's guidance runs directly. Agents
run them as `bun run agent-tool bun x <name> [--cwd <package>] -- [args...]`,
which runs the checkout's own `node_modules/.bin/<name>` with the pinned Bun.
Use it in place of a `bunx <name>` spelling in a guide: direct `bunx` and
`bun x` can download a package, so they receive no generated allow rule and
keep the harness default.

| Executable | Class | Installed in | Guidance |
| --- | --- | --- | --- |
| `tsc` | `local`: allowed | root | [`AGENTS.md`](../../AGENTS.md) and [client SDK seams](client-sdk/client-sdk-seams.md) type checks |
| `commitlint` | `local`: allowed | root | [`AGENTS.md`](../../AGENTS.md) PR title check |
| `cap` | `local`: allowed | [`packages/app-capacitor`](../../packages/app-capacitor/) | [Maestro](../../packages/app-capacitor/maestro/README.md) native syncs |
| `wrangler` | `release`: no generated allow rule; follows user policy | [`packages/api`](../../packages/api/), [`packages/app-web`](../../packages/app-web/), [`packages/metrics`](../../packages/metrics/), [`packages/website`](../../packages/website/) | [Worker deletion](operations/greenfield-reset.md) and [log tails](api/api-request-cost.md); it can also deploy |

Classify a whole executable by its riskiest subcommand, and add a CLI here and
in [`agent-tool.json`](../../agent-tool.json) before guidance tells agents to
run it. Package scripts are not classified, so `bun run` and `agent:run` keep
the harness default.

## Documentation links

`bun run lint:doc-links` (in `check:fast` and the push gate) reads every tracked
Markdown file except the managed skill copies and fails on:

- a relative link or image whose target is not a tracked file or directory
  (other checkouts lack an untracked one, so `git add` a new target first);
- a fragment naming no heading or explicit anchor in its Markdown target
  (GitHub's slug rules), or a `#L<n>` line past the end of its target;
- a link to `https://github.com/a2f0/tearleads/{blob,tree}/main/...` whose
  path or fragment fails the same checks, since those links break on the next
  rename just as relative ones do;
- in [`docs/`](../) and [`formal/`](../../formal/), a code span naming an
  existing repository path that is not a link. Write
  [`packages/crypto/src/identity/challenge.ts`](../../packages/crypto/src/identity/challenge.ts),
  not a bare code span, so readers on GitHub and on the website can open the
  file. Spans with globs, braces, or placeholders are not checked;
- an inline link whose text is one code span naming a declaration (`Name` or
  `Name(args)`), such as
  [`TearleadsOptions`](../../packages/client-sdk/src/TearleadsOptions.ts),
  when its TypeScript or JavaScript target does not declare that name at top
  level, or not within the `#L` lines the link names. A barrel's
  `export { … }` counts. The path check alone passes after a rename or move
  that leaves the old file behind. Text naming the file itself (`a.ts`, or `a`
  for `a.ts`) is a file link and dotted text names a member, so neither is
  checked: link a member through its interface's name.

`bun run lint:doc-links -- --fix` links those code spans and points a symbol
link whose name moved at the one tracked source now declaring it (re-exports
aside); rewrap any line it pushes past 80 columns before `lint:markdown`.
`-- --external` also probes each external URL once and fails only on answers
that prove a link dead (404, 410, or an unknown host); authorization walls, rate
limits, and server errors are printed as unverified. External probing needs the
network, so it is in no gate; run it when editing links and before a
documentation release. Name documents as arguments to check only those. The
scanner reads a link's destination from the line holding its `](`, so keep each
destination on that line. The `validate-docs` skill walks through a full
documentation review.

The website publishes the documents listed in
[`packages/website/src/technicalDocs.ts`](../../packages/website/src/technicalDocs.ts)
under `/docs/`. Its build rewrites their relative links to the published page or
to the file on GitHub, so a link that passes this check also works on the site.

## Source shape

`bun run lint:source-shape` checks tracked working files. `--staged` checks the
index, and `--range <base>..<head>` checks changed files in the right-hand commit.
Three-dot ranges use the merge base for the changed-file list and still read
the right-hand commit. Both partial modes read the baseline from the same Git
snapshot as the source. Unstaged edits cannot hide a committed violation or
grant an unstaged allowance. Renames check both the old and new path.

Changing
[`scripts/checks/sourceShapeBaseline.json`](../../scripts/checks/sourceShapeBaseline.json)
or [`.agent-tool-skills.json`](../../.agent-tool-skills.json) triggers a full
scan of the selected snapshot, including unchanged source. The
baseline rejects unknown fields, invalid counts, empty or duplicate export
allowances, and unused permissions. Remove suppression counts and star-export
specifiers together with the source constructs they allow.

The default budget is 500 lines and 20,000 bytes per file; Markdown gets
40,000 bytes under the same line limit, because prose, tables, and link markup
are byte-heavy. File-size allowances are exact: an allowance above its file's
current size fails as stale, so a commit that shrinks an over-limit file lowers
its allowance in the same commit, and the slack cannot be spent later without
review. Once a file fits the default budget, remove its allowance. Increases
require reviewer context. Holistic dependency-cruiser configuration and
long-form design or reference documents can warrant larger budgets when
splitting would obscure the relationships they describe; the numeric allowance
is still the enforced limit.

Some allowances are intentional exceptions, not split debt, so growth stays
visible and needs a reviewed bump:

- [`packages/client-sdk/src/index.ts`](../../packages/client-sdk/src/index.ts)
  is the SDK's public barrel; it names every public export.
- [`scripts/architecture/subsystems.ts`](../../scripts/architecture/subsystems.ts)
  is the subsystem registry, which `bun run lint:architecture` checks against
  every source file.
- [`dependency-cruiser.config.ts`](../../dependency-cruiser.config.ts) is a
  holistic rule configuration that reads as one policy.
- [`formal/tla/document-sync/DeferredTailSettlement.tla`](../../formal/tla/document-sync/DeferredTailSettlement.tla)
  has no clean split. Every `.tla` file under [`formal/tla/`](../../formal/tla/)
  must be a registered model with its own configuration
  ([`scripts/checks/checkProtocolModels.sh`](../../scripts/checks/checkProtocolModels.sh)),
  and each abstraction-map table binds its tokens to one module, so a helper
  module would need a contrived configuration and would split the map.

Grouped re-export lists and copy catalogs split by area instead. The validators
response barrel re-exports one module per API area from
[`packages/validators/src/response/areas/`](../../packages/validators/src/response/areas/)
through approved star exports; export names, and so OpenAPI component names,
stay the same. The Explorer label lookup in
[`labels.ts`](../../packages/app/src/mini-apps/explorer/labels.ts) composes one
catalog per area from `*Labels.ts` in
[`packages/app/src/mini-apps/explorer/shared/`](../../packages/app/src/mini-apps/explorer/shared/),
so new copy lands in its area's catalog.

Generated and tool-owned files are excluded rather than given allowances,
because their generators and drift checks own their shape, including the OpenAPI
artifact and its generated types, Drizzle migration outputs, `test-timings.json`
tables, `subsystemSurfaceBaseline.json`, `duplicationBaseline.json`, Lean
vector fixtures, the Xcode project file, and every skill listed in
[`.agent-tool-skills.json`](../../.agent-tool-skills.json). Add a new
generated output to `ignoredPathPatterns` in
[`scripts/checks/lintSourceShape.ts`](../../scripts/checks/lintSourceShape.ts)
together with the generator.

## Duplication ratchet

`bun run lint:duplication`, in `check:fast` and the push gate, runs
agent-tool's duplication ratchet against
[`scripts/checks/duplicationBaseline.json`](../../scripts/checks/duplicationBaseline.json).
It counts each directory's duplicated lines: duplicate blocks plus parametric
clones, test files included, which is the `dup` column of
`bun run agent-tool deslop --by-dir --include-tests`. A directory fails when it
exceeds the larger of its entry and the file's 100-line threshold; one with
fewer lines than its entry passes and is listed. Counts are per directory, not
recursive, and come from tracked files as the working tree holds them. A block
counts in every directory that holds a copy, so copying code also grows the
directory it came from.

When a directory grows, the report names the files that carry its duplicated
lines and the code they repeat. Reuse that code when the copies are the same
concept, with the same lifecycle and error contract. Otherwise record the
growth with `bun run lint:duplication -- --apply` and give the reason for
each raised entry in the PR body. A drop is kept only when someone records
it: the check passes a directory below its entry and only lists it, so the
room can later be refilled without review. A change that removes duplication
records its lower counts the same way;
[`deslop-campaign`](../../.claude/skills/deslop-campaign/SKILL.md) does this
for every slice. Like the gate's Biome and Knip steps, the check reads the
working tree, so uncommitted edits count too and a local pass does not prove
the pushed commit passes; CI's `Lint` job is the authority. The gate runs it
last, so cheaper steps report first.

When GitHub reports a conflict in the baseline, merge the base, take its side
(`git checkout --theirs -- scripts/checks/duplicationBaseline.json`), and run
`--apply` on the merged tree instead of merging entries by hand. Starting from
the base's entries, the recording reports the branch's own rises; give the
reason for each.

Merges do not wait for an up-to-date branch, so two pull requests can each
pass and together grow a directory, such as one under the threshold that both
add to. Replaying each consecutive pair of the 40 pull requests described
below as if they were concurrent found no such case. If one reaches `main`,
record the merged counts with `--apply` in a pull request that names the two
merges. Until it lands, every pull request's next `Lint` run fails, since CI
checks the merge with `main`, and so does the push gate of every branch that
contains the break; a pull request blocked meanwhile records the same counts
and names the same merges.

A recorded drop is exposed to the same race: if one pull request lowers an
entry while a concurrent one adds copies within the room its base still had,
`main` ends above the lowered entry. `--apply` records every directory's
exact count, so even a pull request that only meant to record a rise lowers
entries that shrank since the last recording; its report says how many fell.
A pull request whose recording lowered any entry checks the branch merged with
a freshly fetched `main` just before merging, in a scratch worktree outside
the checkout. From the repository root:

```sh
git fetch origin main &&
  git worktree add --detach <scratch> HEAD &&
  git -C <scratch> merge --no-commit origin/main &&
  (cd <scratch> && "$OLDPWD/node_modules/.bin/agent-tool" deslop \
    --baseline scripts/checks/duplicationBaseline.json)
git worktree remove --force <scratch>
```

If the merge conflicts or the check fails, merge the pinned base into the
branch and record again, as AGENTS.md's base-integration rule allows.

Entries fail only on growth, not on unrecorded drops, because an exact rule
like source shape's would make every pull request that removes duplication
record it, and so widen this race to all of them.

Replayed over the 40 pull requests merged before it (#3858 to #3899), the
ratchet would have stopped 22, for 120 directory growths: half of them 16 lines
or fewer, and the largest, about 1,900 lines in one directory, from porting
engine workflows to the Rust crates under
[`packages/core/crates`](../../packages/core/crates/). The scan reads every
tracked source file and takes about 13 seconds, the push gate's longest step
(ShellCheck, the next, takes about 8), so the gate grows from about 40 seconds
to about 53, within its 120-second budget. It stays in the gate because a
growth found there costs a local fix instead of a CI run.

The baseline records the scanner's `countVersion`. An agent-tool upgrade that
changes how lines are counted raises it, and the check then asks for
`--apply` in the upgrade pull request instead of comparing counts taken under
different rules. One blind spot: the scanner stops counting a block once it has
more than 12 copies, so copying such a block again lowers the counts instead of
raising them. Review a sharp drop in a recorded entry as closely as a rise.

## Skill placeholders

Skill documents (the Markdown under
[`.claude/skills`](../../.claude/skills/) and
[`.agents/skills`](../../.agents/skills/)) must not contain `$0` through `$9`
or `$ARGUMENTS`, braced or not. Claude Code
substitutes skill arguments into those tokens, so a snippet such as
`awk '{ print $1 }'` reaches the agent corrupted whenever the skill is invoked
with arguments, while the file on disk still looks correct. Use `cut`, `sed`,
or named variables instead; these skills read their arguments from the
appended argument block. `bun run lint:skill-placeholders`, in `check:fast`,
enforces it.

## Python usage

The repository's tooling is TypeScript run by Bun, or shell, and nothing it
builds, tests, deploys, or documents needs a Python interpreter.
`bun run lint:python-usage`, in `check:fast` and the push gate, fails on
tracked Python sources and notebooks, on Python project manifests such as
`pyproject.toml`, `requirements.txt`, `Pipfile`, and `.python-version`, and on
tracked text that runs Python or installs it or its packages: an interpreter
command or shebang, a Python code fence, an operating-system package of the
interpreter or its tools, a package install or run through pip, uv, poetry, or
a similar tool, or the GitHub Action that sets up Python. Prose that
capitalizes the language's name passes; the lowercase spelling counts as a
command. The patterns, and the few files allowed to contain them with the
reason for each,
live in [`scripts/checks/pythonUsage.ts`](../../scripts/checks/pythonUsage.ts).
Managed skill copies listed in
[`.agent-tool-skills.json`](../../.agent-tool-skills.json) are skipped: change
those upstream.

## Canonical ordering

`bun run lint:canonical-ordering` scans
[`packages/crypto/src`](../../packages/crypto/src/) and
[`packages/client-sdk/src/data`](../../packages/client-sdk/src/data/) (non-test
sources) for `localeCompare` called without a locale and for `Intl.Collator`.
Everything sorted under those roots feeds a hash, Merkle root, signed encoding,
or stored identity, and locale collation differs between runtimes, so two honest
devices would disagree. Sort with
[`compareCanonicalStrings`](../../packages/crypto/src/primitives/canonicalOrdering.ts)
from `@tearleads/crypto` instead; a display-only sort that needs collation must
pass an explicit locale and live outside these roots. Roots live in
[`scripts/checks/canonicalOrdering.ts`](../../scripts/checks/canonicalOrdering.ts).
Rust sorts with
[`compare_canonical_strings`](../../packages/core/crates/tearleads-core/src/canonical/ordering.rs),
the same UTF-16 code unit order; `str`'s own order compares UTF-8 bytes and
differs for supplementary characters.

## API migration history

`bun run lint:api-migrations`, in `check:fast`, compares
[`packages/api-shared/drizzle`](../../packages/api-shared/drizzle/) with the
same base the OpenAPI compatibility check uses (`API_MIGRATIONS_BASE_REF`, then
`OPENAPI_BASE_REF`, the pull request base, or the merge base with
`origin/main`). Deployed databases have applied every migration on the base and
Drizzle never re-reads one, so the branch may only append: an edited or removed
base file, a rewritten journal entry, or an appended migration that sorts before
the base's newest fails. The rules live in
[`scripts/checks/apiMigrationHistory.ts`](../../scripts/checks/apiMigrationHistory.ts);
see [schema migrations](api/api-persistence.md#schema-migrations).

## Database schema reference

`bun run lint:database-reference`, in `check:fast`, regenerates the
website's database schema reference in memory and fails when
[`generated/database/postgres.json`](../../generated/database/postgres.json) or
[`generated/database/sqlite.json`](../../generated/database/sqlite.json)
differs; run `bun run generate:database-reference` to rewrite them. Postgres
tables are described by [`packages/api-shared`](../../packages/api-shared/scripts/describeSchema.ts)
(`schema:describe`) from Drizzle definitions; client SQLite tables are parsed
directly from the canonical Rust schema catalog under
[`packages/core/crates/tearleads-client/src/schema/tables/`](../../packages/core/crates/tearleads-client/src/schema/tables/mod.rs)
and its migration registry in
[`migrations_registry.rs`](../../packages/core/crates/tearleads-client/src/schema/migrations_registry.rs)
without invoking `cargo`, and introspected with `bun:sqlite`.
[`scripts/docs/generateDatabaseReference.ts`](../../scripts/docs/generateDatabaseReference.ts)
joins both with the doc comments beside each table. The check also fails when:

- a table has no doc comment;
- a column has no note, from a `Columns:` item or a comment on its property (a
  raw DDL or Rust schema table lists its columns by SQL name);
- a `Columns:` or `Enums:` item names a column the table lacks, or an `Enums:`
  item is malformed or conflicts with a schema enum;
- an `Indexes:` item's opening code span names no key the table declares: it
  gives a primary key, unique constraint, or index's columns in order, with a
  matching `where` predicate when the index is partial (and none otherwise), or
  the key's SQL name (including custom column-level `.unique("name")` names);
- a comment above an index or constraint names none the table declares;
- a schema module declares a table the generator does not see, or a Rust table
  module is missing from `TABLE_GROUPS`.

The rest of the prose is published as written. Each run reports every problem
in both databases. `bun run test:database-reference` covers the comment
parsing, the Rust schema parser, and these checks.

## Docs diagrams

`bun run lint:diagrams`, in `check:fast`, fails when a
[`docs/diagrams`](../diagrams/README.md) SVG's `<style>` block, root font stack,
or ids differ from what `bun run generate:diagrams` writes, or when a diagram
colors an element by attribute, uses a class outside the vocabulary, or lacks a
title, canvas, or matching `viewBox`. The generator,
[`syncDocsDiagrams.ts`](../../packages/website/scripts/syncDocsDiagrams.ts),
resolves the class rules in the website's `docsDiagram.css` through
`siteDocsDiagramTheme` and `tokens.css`, so a diagram shown as an image matches
the site's light and dark themes. The website's `bun test` covers it.

## Shell scripts

`bun run lint:scripts`, in `check:fast` and the push gate, reads a
`git ls-files` inventory. It includes `.sh` files at any depth and shell
shebangs, including extensionless Git hooks. Filename spaces and newlines are
preserved. Invoking from a subdirectory still checks the repository root. The
inventory reads only a file prefix to identify shebangs and skips missing
working files and directories.
Stage new files before running the command.

Explicit exceptions live in
[`scripts/checks/shellScripts.ts`](../../scripts/checks/shellScripts.ts); the
only one is the upstream-maintained Gradle wrapper,
[`packages/app-capacitor/android/gradlew`](../../packages/app-capacitor/android/gradlew).
New templates or generated files need an explicit decision rather than a
directory-wide exclusion.

## Scope

The gates include the production Knip dead-file check, the scoped promise
lint, and the architecture checks; CodeQL runs on demand through the
`run-code-ql-scan` skill, not in CI. Strict Knip mode, private-export checks for
root tooling, full
[subsystem-table](../subsystems.md#registry) generation, and
grouped dependency bots are deliberately out of scope. Add focused architecture
regression tests when changing important boundary rules, rather than an
exhaustive fixture matrix. Dependency advisories are triaged in the
[dependency audit policy](audits/dependency-audit.md).
