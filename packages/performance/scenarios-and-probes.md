# Multi-party scenario profiler and protocol probes

Companion reference to [`packages/performance/README.md`](README.md) for
profiling multi-party keying, revocation, and baseline workflows inspired by
[`packages/bob-and-alice`](../bob-and-alice/README.md), and a new device's
first pull of an account's folder tree.

## Multi-party bob-and-alice scenarios (`perf:scenarios`)

```sh
bun run --filter='@tearleads/client-sdk' build
bun run perf:scenarios --scenario firstMemberAdd --scenario rotationHistory
bun run perf:scenarios --scenario groupShrinkCarry \
  --statements --param-hash --client-statements --payload-audit
bun run perf:scenarios --baseline .test_files/performance/scenarios-<run>.json
bun run perf:scenarios --compare <before.json> <after.json>
```

`perf:scenarios` discovers every `*.test.ts` file under
`packages/bob-and-alice/src/scenarios` and runs each scenario alone from
`packages/bob-and-alice` (`API_DATABASE=memory` unless already set). Whereas
`perf:canaries` covers the app's single- and dual-pane happy-path request
budgets, `perf:scenarios` covers the full multi-party keying protocol: group
shrinks and carry batches, direct and group revocations, multi-rotation
keyrings, stale-path rehydration, concurrent 409 conflict retries, transitive
roster-vouched shares, offline revocation, false-span voiding, and multi-segment
or staged rotation baselines.

An opt-in observer preload (`src/scenarios/scenarioHttpPreload.ts`) hooks the
bob-and-alice in-process API server (`src/harness/apiServer.ts`) and trace sink
(`src/harness/trace.ts`) with zero overhead during normal test runs:

| Field | What it measures |
| --- | --- |
| `runs[].http` | Total HTTP requests, `409` conflicts and `4xx` counts, error codes, request/response wire bytes, server wall time, `x-known-manifests` citations, normalized per-route counts, and `World` harness operation counts |
| `runs[].statements` | With `--statements` (and optional `--param-hash`): API ORM statement counts, per-route statements, transaction/lock-hold counts, and pure read repeats |
| `runs[].clientSql` | With `--client-statements`: client SQLite statements, serialized mutation-lock holds/waits, and top normalized queries across all devices in the scenario |
| `runs[].payloadAudit` | With `--payload-audit` (and optional `--stacks`): per-device HMAC attribution, top request/response field bytes, echo/redelivery/re-downloaded upload bytes, and exact-head re-reads |

Reports are saved under `.test_files/performance/scenarios-<run>.json` and
`.md`, with per-scenario logs and raw captures under `scenarios-<run>/`.
Relative paths for `--baseline` and `--compare` resolve from the repository
root.

## Key rotation, shrink, and revocation scaling (`perf:rotations`)

```sh
createdb tearleads_rotations_probe
bun run --filter='@tearleads/client-sdk' build
DATABASE_URL="postgres://$USER@localhost:5432/tearleads_rotations_probe" \
  bun run perf:rotations --rotations 1,4,8 --depth 3 --samples 1
```

Measures how multi-party access-control mutations and post-revocation recovery
scale with accumulated rotation epochs (`--rotations`) and nested folder chain
depth (`--depth`), against a local PostgreSQL scratch database through both a
wire-counting PostgreSQL proxy and a wire-counting HTTP proxy.

At each tier, the probe sets up a fresh organization with a nested folder chain
(`level-1 -> ... -> level-D`), a shared group on `level-1`, a deeper direct
grantee on `level-D`, and a two-hop roster chain (`Alice -> Bob -> Frank`),
then measures eight phases:

| Phase | What it exercises |
| --- | --- |
| `group-share` | `shareWithGroup` on the chain root plus descendant re-citation |
| `group-shrink` | `removeUserFromGroup` policy commit and container rekey carry after `R` accumulated rotations |
| `stale-writer-repair` | Idle pre-rotation writer edits a document, triggering `409` refetch, keyring walk, content-key repair, and commit |
| `direct-revoke` | `revokeGrant` on `level-1` carrying intermediate levels above the deeper direct grant |
| `grantee-subtree-repair` | Deeper direct grantee holding a pre-revoke path edits and repairs its own subtree inline (when `--depth >= 2`) |
| `subtree-move` | `moveContainer` rotating the moved folder key (and removing inherited group access when `--depth >= 2`) |
| `fresh-reader-hydration` | Freshly logged-in install (empty SQLite DB) discovers and decrypts the document across the accumulated folder keyring |
| `roster-vouched-share` | Fresh self-anchor admin shares a folder with a transitively enrolled member (`Alice -> Bob -> Frank`) without importing their link |

Each phase records wall time, HTTP requests, `409` conflicts, request/response
wire bytes, PostgreSQL statements/round trips/rows/bytes, actor local SQLite
calls/mutation-lock holds/`EXPLAIN QUERY PLAN` flags, and process CPU/memory
peaks. Reports are saved under `.test_files/performance/rotations-<run>.json`
and `.md`.

## Rotation baseline scaling (`perf:baselines`)

```sh
createdb tearleads_baselines_probe
bun run --filter='@tearleads/client-sdk' build
DATABASE_URL="postgres://$USER@localhost:5432/tearleads_baselines_probe" \
  bun run perf:baselines --sizes-mb 1,5,13 --chunk-mb 6 --samples 1
DATABASE_URL="postgres://$USER@localhost:5432/tearleads_baselines_probe" \
  bun run perf:baselines --sizes-mb 13 --race --samples 1
```

Measures how multi-linked document unlink rotation baselines scale with
incompressible history size (`--sizes-mb`, default `1,5,13` MiB) across inline
single-segment baselines (`1 MiB`), multi-segment inline baselines (`5 MiB`),
and staged `/baseline-stages` uploads (`13 MiB`, past the 16 MiB base64/envelope
single-request ceiling), against local PostgreSQL through both wire-counting
proxies.

Pass `--race` to pause Bob's first `POST /documents/:id/unlink` at the HTTP
proxy after baseline preparation/staging, have Alice commit a racing edit, and
release the unlink so Bob receives `409 document_unlink_rotation_baseline_stale`,
resumes the stage via `GET /baseline-stages/:id`, uploads a tail segment, and
commits. (The racing peer's single sync request is included inside the
`first-unlink-rotate` window.)

| Phase | What it exercises |
| --- | --- |
| `seed-history` | Chunked creation and editing of incompressible random hex text up to `sizeMiB` |
| `first-unlink-rotate` | Unlinking the second folder (`inline` or `/baseline-stages`), plus `409` tail retry when `--race` is enabled |
| `fresh-reader-sync` | Freshly logged-in empty-DB install discovers, syncs across baseline pages, and decrypts the full document |
| `second-unlink-rotate` | Re-linking into the second folder, appending one edit, and unlinking again across an existing baseline group |

Each phase records wall time, baseline mode (`inline` vs. `staged`), staged
segment upload and stage-resume counts, HTTP requests/`409`s/wire bytes,
PostgreSQL statements/round trips/rows/bytes, actor local SQLite attribution and
`EXPLAIN QUERY PLAN` flags, and process CPU/peak RSS delta. Reports are saved
under `.test_files/performance/baselines-<run>.json` and `.md`.

## New-device folder pull (`perf:hydration`)

A device with an empty local database pulls every folder before it can list
or name one. The command line does this on every command, and the app does
it on a new install. A production account of 54 folders took the command
line about a minute, which is its limit for the pull, in 183 requests. This
probe measures that pull as the tree grows: how many requests it makes for
each folder, and how many of them run one after another.

```sh
createdb tearleads_hydration_probe
bun run build:runtime
DATABASE_URL="postgres://$USER@localhost:5432/tearleads_hydration_probe" \
  bun run perf:hydration
DATABASE_URL="postgres://$USER@localhost:5432/tearleads_hydration_probe" \
  bun run perf:hydration --folders 54,500 --fanout 10 --samples 2 \
    --latency-ms 300
DATABASE_URL="postgres://$USER@localhost:5432/tearleads_hydration_probe" \
  bun run perf:hydration --folders 54 --samples 2 --latency-ms 300 \
    --documents-per-folder 2
```

It boots the API in this process, as the
[reload probe](README.md#document-reload) does, and registers a new account
through the SDK on every run. For each `--folders` size (default `50,200`),
the account's tree grows to that many folders in all, counting the root and
the system folders registration provisions. The tree is breadth first, with
`--fanout` children per folder (default 10), created through the SDK's folder
store as the [realtime probe](README.md#realtime-hub-interest-authorization)
creates them, so seeding is as slow as it is there.

Then, `--samples` times (default 3), a new device signs in with the account's
keys over an empty in-memory database and pulls the tree as the command
line's [`loadFolderTree`](../cli/src/folderTree.ts) does: it reads the
memberships, opens the folder store and refreshes it, and waits until the
sync coordinator is idle and no request is in flight. A pull is refused, not
measured, if a request failed, if the SDK logged an error, if the device
holds a different number of folders than the account, or if a folder's
metadata did not sync. Only the measured devices reach the API through the
counting HTTP proxy, so seeding is neither counted nor slowed by
`--latency-ms`, and a pull starts only once the seeding device has sent
nothing for half a second.

| Field | What it measures |
| --- | --- |
| `requests`, `byRoute` | The device's API requests, by route template, from the SDK's request metrics. Each route also gives `peakInFlight`, the most of its requests in flight at once, and `waitingMs`, the wall time with at least one of them in flight |
| `waitingMs` | Wall time with at least one request in flight. The rest of `totalMs` is time with nothing in flight: device work that no request overlapped. The API runs in this process, so its work counts as waiting |
| `phases` | `signIn`, `list` (the memberships, the folder listing and each folder's proof) and `metadata` (the folders' metadata documents, until idle): the time each took and the requests it started |
| `serialRequests` | The most requests that ran one after another, none overlapping the next: the round trips the pull waits for in series |
| `peakInFlight` | The most requests in flight at once |
| `totalMs` | From building the SDK until every sync lane was idle |
| `http` | Requests on the wire with request and response body bytes per route, from the counting proxy |
| `database` | PostgreSQL traffic through the counting proxy, as in the realtime probes |
| `apiSql` | With `--statements`: in-process ORM statement, transaction, lock-hold, pure-repeat, and per-route attribution |
| `localSql` | The device's SQLite statement count, top normalized queries, mutation-lock holds, and `EXPLAIN QUERY PLAN` scan/temp-B-tree warnings |

The summary gives medians per size and `requestsPerFolder`, the median
request count over the folders pulled.

Against a local API a round trip costs almost nothing, so a pull that sends
its requests in series looks as fast as one that sends them together.
`serialRequests` counts that difference, and `--latency-ms` turns it into
time: every request of a pull waits that long before it reaches the API.
Sending requests together lowers `serialRequests` and the time under
latency, and leaves `requests` alone; removing requests lowers all three.
When the probe was added, on 2026-11-29 at `8d41f6ac7`, a 54-folder pull made
176 requests, 136 of them in series and at most 4 at once, with no latency
and with 300 ms alike; a 200-folder pull with no latency made 623 and 476.
With `--latency-ms 300` the 54-folder pull took 57.5 seconds, close to what
the production account above took. Each folder's metadata then synced after
the one before it: two requests a folder, 108 of the 136 in series.

Since 2026-11-30 the SDK syncs four folders' metadata at once. The 54-folder
pull makes 179 requests, 56 in series and at most 5 at once, and takes 22
seconds at 300 ms; the 200-folder pull with no latency makes 626, 176 in
series. The three more requests are folders read again because their listing
landed while they were being read. The pull still makes three requests for
each folder, none of them batched.

`serialRequests` is read from when requests overlapped, not from which one
waited for which, so two unrelated requests that happen not to overlap count
as a chain. Compare a change at the same `--folders` and the same
`--latency-ms`.

`serialRequests` says how long the chain is, and `byRoute` says which
requests are in it. A route whose `peakInFlight` is 1, and whose `waitingMs`
under `--latency-ms` is about its count times the latency, is sent in series;
a route sent four at a time waits about a quarter of that. `phases` splits a
pull by time, and folders' metadata starts syncing before the listing ends,
so a change that runs requests together also moves requests from `metadata`
to `list`. Compare routes, not phases, across such a change. `totalMs` less
`waitingMs` is not a floor: requests sent together also overlap device work
that used to run between them.

Request, statement and `serialRequests` counts should repeat on any machine
to within a few; times will not. The latency is one fixed wait per request,
not a network: it has no jitter, bandwidth or connection limit. With
`--documents-per-folder 0` (default) the pull lists and downloads no
documents, as the command line's does not; with `--documents-per-folder > 0`
each created folder holds that many notes and the new device opens
device-first reconciliation until every note has downloaded. Reports are saved
as `.test_files/performance/hydration-<run>.json`. `perf:sweep` runs the
54-folder `--latency-ms 300` configuration as its `hydration` suite; pass
larger `--folders` or `--documents-per-folder` by hand when exploring scale
axes.
