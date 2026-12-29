---
name: optimize-ci
description: Cut CI wall-clock time in measured rounds using ci timings without checking less, shipping each lever through ship-pr.
---

# Optimize CI

Make developers wait less for the exact same verdict. Every test, check, and
required job must still run; a faster pipeline that checks less is a regression.

## Measuring

Use `agent-tool ci timings` (read-only over `gh`; run `agent-tool ci timings
--help` for flags, using the repo's or workspace's pinned CLI). Key entrypoints:
`--workflow <file> --gate <job>` for p50/p90 wall clock, `lastToFinish` lanes,
`overThresholdShare`, and queue lag; `--run <id>` for step breakdown; `--job <id>`
for Turbo cache hits and Bun test file durations; `--json` for exports. Shard
counters strip into one lane (`Test (api 1/3)` → `Test (api)`).

## Procedure

1. **Scope**: read repository CI policy (required checks, aggregate gate jobs,
   path filters, cache bridges, merge rules). Target PR median and p90 wall clock
   to the gate job.
2. **Baseline**: run `ci timings` over 50–80 runs for PRs and the default branch
   separately (plus any scheduled uncached run). Record wall p50/p90,
   `lastToFinish`, top job medians, and `overThresholdShare`.
3. **Critical path**: drill into the top `lastToFinish` lane via `--run` and
   `--job`, then name the next 2–3 lanes so one round cuts past the exposed
   followers too.
4. **Apply levers, safest first**:
   - Split serial work across runners; balance shards by measured duration
     (`--shard` with `--timings`), never file count, and guard the timings file
     with a policy test so missing data cannot silently revert to count splits.
     Split an oversized single file when independent.
   - Use runner cores (check CI defaults like Playwright's half-core default,
     TLC `-workers`, pool sizes) with measured memory headroom; isolate
     timing-sensitive e2e suites. Schedule longest items first.
   - Cache rebuildable toolchains, browsers, package stores, compiler outputs
     (Xcode DerivedData/SwiftPM, Gradle), and task results keyed strictly on
     their true inputs. Narrow cache keys and path filters so routinely bumped
     files (version fields, lockfiles) do not bust caches.
   - Remove duplicate work across jobs racing on the same cache entry.
   - Never delete/skip tests, loosen assertions/timeouts, drop backends, make
     required checks optional, or serve stale cache hits.
5. **Prove each lever**: ship one lever per PR via [ship-pr](../ship-pr/SKILL.md)
   on a run that actually executes the lane (or an uncached dispatch). Include
   baseline vs. after numbers with run IDs and a policy test guarding shard/gate
   job names.
6. **Re-measure after merge** over post-merge runs and report p50/p90 delta;
   iterate from step 3 on the new critical path.
7. **Record lessons**: repo-specific CI notes in that repo's docs; cross-repo
   lessons in `a2f0/agent-tool`'s [references/lessons.md](references/lessons.md).

## Pitfalls

- Actions caches read only from the PR's ref and the default branch; a PR
  started while default-branch CI is still writing misses entries by timing.
- Pass shard arguments into Turbo/Nx tasks so shards cache independently.
- More shards cost runner startup and queue slots (especially macOS): compare
  `startLagSeconds` p90 and gate unaffected lanes with path filters.
- Exclude re-runs from wall-clock stats; use runner case durations rather than
  Turbo's buffered timestamps.
- Matrix/reusable-workflow renames break required checks — update rulesets,
  `agent-tool.json`, and aggregate gates together.
- Reshuffling shards can expose cross-file test leaks; run every new shard
  before pushing, and test with `CI=true` when config branches on `CI`.
- Duration hint files must ignore removed items and weight unknown ones so
  renames never fail CI.
- Strict up-to-date branch rules serialize PR CI; account for merge policy in
  wall-clock cost.
