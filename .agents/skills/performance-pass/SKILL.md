---
name: performance-pass
description: Speed up a page or embedded viewer in measured rounds with agent-tool perf without changing output, then carry the release to consumers.
---

# Performance Pass

Each round measures, changes one lever, proves visual/output fidelity is
unchanged, re-measures, and ships. Numbers decide what lands; any change to a
pixel, mesh, or behavior is a regression.

## Measuring

Use the repo's or workspace's pinned `agent-tool perf` (`serve`, `measure`,
`shot`, `diff`, `graph`; run `agent-tool perf --help` for options). It drives
Chrome via the repository's installed `playwright` (use `--from checkouts/<name>`
from a matrix workspace; never fetches Playwright). Start `perf serve <dir>`
with `agent-tool proc start --label serve -- <pinned-agent-tool> perf serve <dir>`
and stop it with `agent-tool proc stop`. Always measure both default (40 ms,
20 Mbps, 1x CPU) and slow mobile (`--latency 150 --mbps 5 --cpu 4`) profiles.

## Procedure

1. **Scope**: name target pages, the `--ready` expression (first frame drawn,
   `aria-busy` cleared, hydration flag), and every downstream consumer embedding
   the package. Read each repo's guidance for validation, versioning, and shipping.
2. **Baseline**: build the base commit into a scratch directory (`git archive
   <base> | tar -x -C <dir>`, link `node_modules`), serve it over HTTP/2, and
   measure both profiles with `--waterfall --profile`. Inspect live deployment
   headers (`curl -sSI -H 'Accept-Encoding: br, gzip'`) for compression,
   `cache-control`, and HTTP version.
3. **Read the bottleneck**: separate network (chained requests, bytes, queueing)
   from main-thread CPU (inclusive profile table after `network done`).
4. **Pick one lever, safest first**:
   - *Transport*: modulepreload hints (`perf graph`), fewer request chains,
     compression, cache headers.
   - *Deferral*: construct off-screen/hidden modes on first use while keeping
     the first frame identical and deferred features intact.
   - *Same-output speedups*: faster algorithms, fewer allocations, typed arrays,
     reused buffers (prove byte-identical outputs, not just visual similarity).
   - Never lower resolution, LOD, sampling, or quality, drop content, or swap
     bundlers/engines unless asked.
5. **Prove fidelity**: run the repo's pixel, geometry, and browser suites plus
   `perf shot` + `perf diff` comparing base vs. change at the same viewport.
   Diff two base shots first to identify any non-deterministic regions without
   loosening repo thresholds.
6. **Re-measure**: keep the change only when both profiles' medians improve
   beyond the base's min-max spread; report before/after medians and
   `networkDoneMs`.
7. **Ship & propagate**: ship via [ship-pr](../ship-pr/SKILL.md) with
   measurements in the PR body, then bump each consumer to the published release
   and verify locally when servable.
8. **Record lessons**: repo-specific findings in that repo's docs; cross-repo
   lessons in `a2f0/agent-tool`'s [references/lessons.md](references/lessons.md).

## Pitfalls

- Always serve over HTTP/2 (HTTP/1.1's 6-connection cap masks preload wins) and
  pre-compress once per file, not per request (`perf serve` does both).
- Place host preload links in `<head>` (not shadow DOM), clean up after load,
  and skip host-replaced shared assets.
- Use ≥5 runs (7 for close calls); check `uptime` first since competing suites
  skew CPU-throttled runs — interleave base/change and confirm via `--profile`.
- Deferred work is output-neutral only if flushed before any writer mutates its
  inputs; test deferred vs. eager instances step by step.
