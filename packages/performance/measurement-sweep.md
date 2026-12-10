# Measurement sweep

Companion reference to [`packages/performance/README.md`](README.md) for
`perf:sweep`, which runs the suites one [ledger](results/README.md) snapshot
holds.

```sh
bun run --filter='@tearleads/client-sdk' build
bun run perf:sweep
bun run perf:epoch record --sweep .test_files/performance/sweep-<run>.json \
  --id 001-<slug> --label '<description>'
bun run perf:sweep --suite canaries --suite inventory --suite plans
bun run perf:sweep --suite plans --canaries .test_files/performance/canaries-<run>.json
```

A sweep runs nine suites one at a time, since two heavy runs at once skew
each other's timings and lock holds. Each gets the same arguments on every
run, so one checkpoint compares with the next and one epoch with the one
before it:

| Suite | Command and arguments | Scratch database |
| --- | --- | --- |
| `canaries` | `perf:canaries --statements --param-hash --client-statements --payload-audit` | none (PGlite) |
| `inventory` | `perf:inventory --canaries <the sweep's canary report>` | none |
| `plans` | `perf:plans --limit 25` over every canary's API statements | `tearleads_plans_probe` |
| `scenarios` | `perf:scenarios` with the same four flags, over the eleven core scenarios | none (PGlite) |
| `reload` | `perf:reload --documents 10,100 --samples 2 --peer-edits 3` | `tearleads_reload_probe` |
| `realtime` | `perf:realtime --sizes 100 --samples 3` | `tearleads_realtime_probe` |
| `rotations` | `perf:rotations --rotations 1,4 --depth 3 --samples 1` | `tearleads_rotations_probe` |
| `baselines` | `perf:baselines --sizes-mb 1,5 --chunk-mb 6 --samples 1` | `tearleads_baselines_probe` |
| `hydration` | `perf:hydration --folders 54 --samples 2 --latency-ms 300` | `tearleads_hydration_probe` |

The core scenarios are `attachmentAccess`, `billingPurgeRecovery`,
`concurrentFirstWriters`, `deviceFirstCatchUp`, `documentPurge`,
`firstMemberAdd`, `groupShrinkCarry`, `multiLinkDocument`, `nestedTree`,
`realtimeHints`, and `rotationHistory`
([`src/sweep/suites.ts`](src/sweep/suites.ts)). Change the list or a probe's
sizes only when starting a new epoch: a snapshot taken with other arguments
does not compare with the ones before it. `perf:scenarios` keeps every
scenario whose name contains a filter's text, so the sweep fails the suite
unless exactly these eleven ran: a new scenario named after one of them
would otherwise join the sum unnoticed.

The sweep drops and creates each probe's scratch database just before the
probe runs, on `postgres://$USER@localhost:5432` unless `--postgres` names
another local server, without a database name. A probe starts the API, which
applies every migration, and a migration that adds a required column cannot
apply to the rows an earlier sweep left; an empty database also keeps one
run's rows out of the next run's plans. Only the six names in the table are
ever dropped, through the server's `postgres` database. A probe run on its
own, outside a sweep, keeps the database it is given: recreate that one by
hand when its migrations fail. Each probe gets its own `DATABASE_URL`, and
a `DATABASE_URL` exported in the calling shell reaches no suite: the canaries
and scenarios measure PGlite and would otherwise measure that database
instead.

`--suite` runs some of the suites, in sweep order whatever order they are
named in. The inventory and the plan screen read the canaries of the same
sweep; when the canaries are not part of it, `--canaries` names an earlier
report, and without one those two are skipped.

The sweep saves `sweep-<run>.json` under `.test_files/performance/`, with
each suite's status, arguments, wall time, report, and log, and each suite's
output under `sweep-<run>/`. It prints one line per suite, with the end of
the log of one that failed, and exits nonzero unless every suite it ran
passed and saved a report. A suite that runs longer than 45 minutes is
stopped and counted as failed. Each suite leads a process group that its
own test processes stay in, and the whole group is killed when the suite
ends or is stopped, so nothing it started runs on into the next suite.
Interrupting, hanging up on, or terminating the sweep kills the running
suite's group as well and saves no manifest: the reports of the suites that
had finished are still under `.test_files/performance/`, to pass by flag.

`perf:epoch record --sweep <manifest>` records the nine reports of one
snapshot: each from the manifest unless a flag (`--plans <path>`) names it.
It refuses when a suite has neither, naming the suites, so a snapshot never
silently lacks a dimension. That covers a suite that failed, one that was
skipped, and one a `--suite` run left out. To finish a sweep whose reload
probe failed:

```sh
bun run perf:sweep --suite reload
bun run perf:epoch record --sweep .test_files/performance/sweep-<first-run>.json \
  --reload .test_files/performance/reload-<rerun>.json \
  --id 001-<slug> --label '<description>'
```

A checkpoint is recorded before its pull request exists, and its note is
best written after its analysis has been read. `perf:epoch annotate` sets
either on a snapshot already recorded, in the snapshot and the manifest, and
renders the views again; nothing it measured changes:

```sh
bun run perf:epoch annotate --id 001-<slug> --pr <number>
bun run perf:epoch annotate --id 001-<slug> --notes '<what moved, and why>'
```

A checkpoint row without a pull request number cannot be traced to the
change it measured, so set each one before the epoch's final snapshot is
merged. The baseline measures `main` and has none.

The ledger keeps, beside the statement counts, the bytes PostgreSQL returned
on a settled reload and on the fresh-reader rotation phase. A read that
selects a wider row moves those and no statement count, so they are the rows
that catch an over-fetch.

The ledger marks a count that moved less than a repeat of one revision moves
it as unchanged. The two timings it tracks, total client SQLite time and
the longest mutation-lock hold, follow machine load far more than they
follow the code: compare them only between sweeps run on an idle machine,
and say so in the snapshot's `--notes` when one was not.
