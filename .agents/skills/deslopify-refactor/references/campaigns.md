# Multi-Wave Campaigns and Coverage Parity

## Coverage parity for deleted or merged tests

Running tests before and after cannot prove lost coverage, because a deleted
test fails by not running. For every slice that deletes or merges test cases:

1. **Map each case**: in the PR body, list every deleted or merged case beside
   the test that now covers its inputs and assertions. A case with no covering
   test stays.
2. **Compare coverage**: run the slice's tests with lcov output from the same
   directory on the base and on the branch (`bun test --coverage
   --coverage-reporter=lcov`, `vitest run --coverage.reporter=lcov`, or
   `cargo llvm-cov --lcov`), save as `base.lcov` and `branch.lcov`, then list
   what stopped running:

   ```sh
   for side in base branch; do
     while IFS= read -r record; do
       case "$record" in
         SF:*) file=${record#SF:} ;;
         DA:*,0 | DA:*,0,* | BRDA:*,- | BRDA:*,0) ;;
         DA:*) entry=${record#DA:}; echo "$file:${entry%%,*}" ;;
         BRDA:*) entry=${record#BRDA:}; echo "$file:${entry%,*}" ;;
       esac
     done < "$side.lcov" | LC_ALL=C sort -u > "$side.lines"
   done
   LC_ALL=C comm -23 base.lines branch.lines   # covered on base, not branch
   ```

   Expect no production file in the output, and include the comparison in the PR
   body. Keep test consolidation out of slices that edit production code so line
   numbers stay comparable. Note when the tool omits branch records (`BRDA`), as
   Bun does.
3. **Break each merged security assertion**: for a consolidated refusal, access,
   keying, or signature check, temporarily invert the guard it covers, confirm
   the consolidated test fails, then restore the guard.

## Campaign and multi-wave mode

Keep individual PRs reviewable (roughly 600–1,200 changed lines or one cohesive
module/theme per PR). To materially shrink a large repository or monorepo,
increase **wave throughput** rather than PR size:

1. **Rank the full backlog first**: run `agent-tool deslop --by-dir
   --include-tests --json` alongside dead-code (`knip`) and architecture checks,
   and group leads into disjoint directory or lens slices (test helpers,
   high-ratio test directories, sibling parametric clones, micro-files, dead
   surface area). Order slices by `duplicated lines removed x safety` (`dup`
   column), not net LOC. Re-survey at the start of each wave because merges
   reorder hotspots.
2. **Partition disjoint slices per wave**: assign non-overlapping directories to
   parallel workers (or consecutive waves) so branches do not conflict. Ship one
   slice end-to-end before fanning out to measure review and CI cost; merges
   stay serial.
3. **Ship every slice independently**: each slice gets its own baseline,
   equivalence claim, verification, independent review, and
   [ship-pr](../../ship-pr/SKILL.md) merge. Continue through planned waves until
   the target scope or high-yield backlog is exhausted.
4. **Lock in each slice**: where the repository keeps a duplication ratchet,
   record lower counts (`agent-tool deslop --baseline <file> --apply`) in each
   slice; propose one before wave 2 if none exists. When parallel slices
   conflict on the baseline file during base integration, take the base's side
   (`git checkout --theirs -- <file>` on merge, `--ours` on rebase) and rerun
   `--apply` instead of hand-merging entries.
5. **Track cumulative progress**: put per-PR accepted/deferred records in each
   PR body and track remaining backlog in a GitHub issue (via
   `agent-tool issue open` when explicitly requested) or summary report. Report
   hotspot counts before and after; never commit a running ledger file.

## Across many repositories

Follow the coordinating workspace's sweep rules (status, sweep ledger, one
delegate per repository, `ship-pr` each). Run `agent-tool deslop --json` (or
`bun run deslop --json`) first and attach each repository's leads to its
delegate brief. For large monorepo packages, run parallel read-only surveys by
lens, then assign disjoint directory slices with centralized verification.
Close repositories with no worthwhile candidates as `unchanged` quickly and
record what was checked.
