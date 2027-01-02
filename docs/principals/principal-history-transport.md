# Principal-policy history transport

The [principal-policy](../glossary/principals.md#principal-policy-state) GET
route returns [at most 32 historical entries](../limits-hard.md#principals) per
page, plus the artifacts for one pinned signed [head](../glossary/sync.md#head).
The initial request chooses the current head; subsequent requests send its
`stateHash` and the returned `historyPage.nextAfterVersion` as `afterVersion`. A
null next cursor means the entire prefix before that head has been delivered. A
later policy update does not move the requested pin. An unpinned read may
instead name the head its client holds as `ifVersion` and `ifStateHash`; when
that pair is the live head, the reply is `{unchanged: true, head}` with no
artifacts or history. Adding `resume=true` asks the server to start after
`ifVersion` when the live head has strictly advanced past
`(ifVersion, ifStateHash)` and the stored history still contains that exact
state at `ifVersion`; any mismatch, rollback, or absent `resume` falls back to
the ordinary first page from version 0. The conditional parameters are refused
together with `stateHash` or `afterVersion`, or as a partial set. Every page
rechecks current read authorization and verifies the current policy before
reading historical data; historical membership does not restore revoked access.
Each returned historical entry is checked against the server's locally
authenticated prefix and inclusion index; see
[incremental verification](principal-history-pages.md#api-verified-progress).

The engine's
[`fetch_and_verify_principal_policy_history`](../../packages/core/crates/tearleads-engine/src/admin/policy_history.rs)
reads the pages from the first one, checks each before it asks for the next, and
saves the history with its [checkpoint](../glossary/sync.md#checkpoint) after
the last one. See [the recovery
guide](../developer/principals/principal-history-recovery.md) for what is saved,
when it is used again and what protects it.

## Preparation continuations

The principal-policy read, organization-policy write, and compound group-policy
commit require durable preparation of committed heads before doing cold history
work inside their operation transaction. Missing preparation rolls back that
entire transaction before a shared batch runs outside it. The response then has
status 202 and the strict JSON body

```json
{
  "code": "principal_history_preparation_pending",
  "committed": false,
  "progressToken": "<64 hex characters>"
}
```

The opaque token identifies a change in preparation caches; it is never
authorization evidence. A same-target attempt with no cache change returns a
terminal 503. Dependency changes are tracked by the client's repeated-token
guard too. Invalid prefixes drain oldest first, in bounded chunks, so damage
deep in an old subtree eventually rebuilds from genesis. The token includes the
oldest hint identity as well as the newest prefix, making that repair
observable.

Dependency continuations identify the required policy or strict
[Admins](../glossary/principals.md#organization-admins-group) history. When
rollback removes a newly inserted successor, preparation uses its committed
predecessor; future citations and the successor are checked again on the next
attempt. Each final transaction repeats current authorization and head checks.
Each newly inserted successor has a separate one-entry verification allowance,
including later verification of that same head as a strict Admins authority.
Storing a reserved Admins state, at provisioning or as a successor, verifies it
both ways in that transaction, so its strict authority progress publishes with
its policy progress. The first principal it governs then usually commits
without a preparation round; hint publication is best effort after commit, so
a write racing it or a failed publication can still see a 202. A successor
first verifies its committed predecessor both ways: an unprepared authority
prefix yields a 202 that prepares that committed head, which a competing
request may also complete, and deep histories keep the bounded loop.
Uncommitted cache hints publish only after a successful outer commit.

Cold server preparation runs after the application transaction rolls back. Each
database has two preparation workers per API process, with at most one active
page per principal. Waiting principals take turns between pages; a principal may
queue two requests, and the total queue holds at most 64. Waiting longer than
two seconds, or reaching either queue bound, returns a temporary 503 before that
preparation task runs. A later request can resume durable progress. This limits
preparation work in each process, not aggregate concurrency across replicas or
ordinary application transactions. Pages retain their entry, byte, and
elapsed-work budgets; one large entry remains an indivisible verification step.

When the preparation queue is full or its bounded attempt makes no progress,
policy PUT routes return HTTP 503 with the exact
`principal_history_preparation_unavailable` code and `committed: false`. This
refusal is emitted only after the operation transaction has rolled back. The
client validates that status-specific response before treating it as a known
failure; it does not retry automatically. Generic, malformed or intermediary 503
responses remain unknown outcomes, as do expired request lifetimes even when a
rollback response arrives. A later user retry starts a fresh operation.

Only a validated 202 permits an automatic retry of the same serialized request.
The API client validates it, preserves the original request bytes, and stops on
transport failure, cancellation, or an authentication-token change. A timeout
does not establish whether a mutation committed. Three consecutive identical
progress tokens stop the loop; unchanged progress delays the next attempt by
250 ms instead of 25 ms. Changing tokens do not consume a lifetime attempt
allowance, so history length has no retry ceiling. Clients and server must run
the same wire contract; there is no capability negotiation.

A background sync lane, such as the one that replays queued changes, does not
loop. It settles after a 202 and runs again after the pause that the answer asks
for, but never in less than 250 ms. The pause doubles with every failure in a
row, up to the 60 seconds of any other one. A move of a folder or a note lets
other changes go first meanwhile, and the write queue shows how its last try
ended. It stores a refusal only once its pause has grown to 2 seconds, the first
pause after any other failure.

## Deadlines and unknown outcomes

Principal-policy reads have a 15-second response deadline, including reading and
decoding the response body. A validated preparation continuation or history page
starts a fresh read deadline on the next request; the deadline is not a lifetime
limit on a history download. A stalled read returns
`principal_history_request_timed_out` as a network failure, reports it once
unless error reporting is disabled, and releases its recovery operation. A GET
can restart once after its own successful session renewal or a recorded renewal
of the same session by another request; unrelated token replacements cannot
restart the read.

Submitted writes await acknowledgement without an implicit client timer, since a
large atomic commit may outlast the read budget. Caller cancellation and
explicit deadlines remain effective; a write interrupted by either returns
`principal_history_outcome_unknown`. Abort does not prove rollback, and the
client does not replay that write automatically. Writes invoke renewal without
replaying under a replacement token; an explicit 401 remains a definite,
retryable HTTP rejection. A token change or abort after submitting a write
returns `outcome-unknown`: the mutation may have committed, and the caller must
refresh state before retrying. Late responses cannot be applied under another
authentication context. Reads and writes accept abort signals; cancellation,
including during body decoding, does not report a network failure or show a
cancellation toast. Read timers bound the built-in fetch transport; custom host
callbacks must also settle or honor their cancellation signal.

A submitted write with a network failure, an unreadable or invalid
acknowledgement, a 408 or 499, or any other server/intermediary 5xx has an
unknown commit outcome. None of these failures permits automatic replay or a
claim that the operation rolled back. Only a valid 202 preparation response or
the validated `principal_history_preparation_unavailable` 503 proves rollback,
and only the 202 permits the continuation loop.

`ApiClient.commitOrganizationGroupPolicyResult` retains that classification for
callers preserving authored requests. Its convenience method still returns a
value or null; default error callbacks report the final outcome classification
once, after transport errors are classified. The HTTP acceptance probe
independently enforces a 15-second deadline on every request, including writes.

## Mutation acknowledgements

Successful principal writes acknowledge each policy the caller authored by the
head it committed (`principalType`, `principalId`, `version`, `keyEpoch`,
`stateHash`, `keyFingerprint`), the server-assigned `createdAt` of the stored
state and payload, and the container mutation results. They echo neither the
signed state nor its payload, projection, [grants](../glossary/access.md#grant)
or [envelopes](../glossary/keys.md#member-envelope), and never `previousStates`:
the author already holds every one of those bytes. The write transaction still
stores and verifies the state against its authenticated history progress, and
final authorization and head checks remain in it. An exact replay re-reads only
the stored state its receipt names, so response size depends on the container
batch alone, not on the policy or the number of retained versions. Echoed
policies were 154,584 of the 168,763 response bytes of the three group policy
commits the request-volume canaries measured before this contract.

The SDK computes the head its own signed state commits to and refuses an
acknowledgement naming any other head. It then rebuilds the acknowledged current
from its request plus `createdAt`; container results carry only the hashes of
what committed (see the [protocol
specification's](../protocol-specification/tlp-03-container-access.md#acknowledgements-and-conflict-codes)
container mutation acknowledgements), which the SDK recomputes from its request.
After those checks, it verifies the signature and successor rule on those same
bytes and appends one accepted state to its authenticated durable prefix and
index, without rebuilding a complete bundle. A server-provided history array
cannot replace that prefix. This contract covers standalone policy writes,
compound group and organization commits, and group creation/deletion; a new
group's own acknowledgement is its group summary. Container and document
[projections](../glossary/sync.md#writer-projection) carry scoped paged
public-history sources. See [compound commit
outcomes](../developer/principals/principal-policy-outcomes.md) for recovery
after a committed response is lost.

## Public projection history

`GET /principals/history` delivers public signed policy snapshots in pages of at
most 32 predecessor states, without payloads or member key envelopes. Its opaque
`grant` binds a user, an authorized object, an organization, and an exact
historical principal head. Each page rechecks current access to that object
inside a bounded history transaction; deleted groups need no live group row. The
server verifies each returned entry against its authenticated history index.
Grants use a separate HMAC domain derived from the configured cursor secret, or
a private random process key when no secret is configured. A process restart in
the latter mode invalidates old grants. The public development cursor key cannot
authorize these reads. A grant has no expiry because every read reauthorizes; it
never establishes a client checkpoint or permits access after revocation.

Callers request pages by supplying the source's opaque `grant` and an optional
`afterVersion` cursor. A caller that already holds a verified copy of the
source head may also pass its hash as `knownStateHash`; the server then answers
each page with `currentState: null`, which a reader accepts only for a request
that named one, checking its own copy's signature, predecessor link, and head
equality on the final page. The engine names no held state and reads every head
from the server.

The compact source builder checks every
[manifest](../glossary/access.md#access-manifest) citation against the signed
directory head and verified chain before issuing any grant. It includes only the
organization payloads needed for those bindings, with exact references for
selective client verification. The engine reads by such a source only the groups
that a page of an organization's history names and that this device does not
hold. For [production
projections](./projection-policy-evidence.md), sync takes the organization
payloads from the evidence and reads the cited groups by [their
policies](../developer/principals/current-principal-consumers.md#groups-that-sync-reads).

## Warm projection request cost

A device that has saved the history of the exact head its caller pins reads
nothing for that head. A read pinned to the head could only return the same
state, or refuse. A new head is read from the first page.

Whether a state is still the current one only the server can say: `GET
/principals/organization/:organizationId/policy` without `stateHash` selects the
current directory head and applies live read authorization and verification to
the organization policy. A caller that holds a verified policy may name its head
(`ifVersion`, `ifStateHash`). An `unchanged` reply counts only if it names
exactly that head. The reply is about 300 bytes, against 17–34 KB for the first
page. A group revocation [rotates](../glossary/keys.md#rotate) the group and
commits a directory successor with it, so the next read of the directory names
that successor.

Skipping the read of a saved head cannot bypass the [rollback,
fork](../security-guarantees/boundaries.md#rollback-and-split-view) or
checkpoint checks, or extend write authority, which the API still decides
against live state. The saved state itself is [used again without a new check of
its
signatures](../developer/principals/principal-history-recovery.md#using-a-saved-history-again).
Registration saves the founding heads that the device signed, so a new
organization's Admins and
[Members](../glossary/principals.md#organization-members-group) heads are not
new to it. Per-workflow budgets are listed under [current-policy request
costs](../developer/principals/current-principal-consumers.md#request-costs).

## Measuring HTTP work

The slow principal-history [acceptance test](principal-history-acceptance.md)
uses a loopback HTTP proxy with a 15-second deadline through each response body.
It records the maximum response size and completed-request latency, and the
total and maximum per-request SQL statement count. An async-local counter covers
queries issued by the route and its preparation work, including PostgreSQL
transaction controls. A PostgreSQL statement represents a driver query;
connection setup and protocol messages are not counted. The logger retains
neither SQL text nor parameters. PGlite's native transaction controls are
outside the ORM logger, so its counts cannot be used as PostgreSQL round-trip
evidence.

For this fixture's fixed member and grant cardinalities, each request must stay
below 1,024 statements. Mutation responses must stay below 200,000 bytes and
cold-recovery responses below 400,000 bytes. These are regression budgets for
history growth, not bounds for arbitrary policy sizes. Each run also records
initial, sampled peak, and final process RSS and JavaScript heap use, plus event
loop delay. These include the test client and fixture objects; final heap use is
not a post-GC retained-memory measurement and does not establish a server-only
memory bound. A passed short diagnostic does not replace the 16,384-version run.

Set `PRINCIPAL_HISTORY_ISOLATED_SERVER=1` to run the route and deadline proxy in
separate Bun processes. This mode requires networked PostgreSQL, shared only
with the fixture process. It issues fixture
sessions in each server process; fixture signing/KEM keys and generated history
stay in the parent. After the first preparation response, it records memory,
kills the server with SIGKILL and starts a fresh process using the same database
and cursor secret. The prepared rows must survive unchanged, and the exact
authored mutation must finish once. Revoked-reader denial and cold decryption
use fresh server processes and real HTTP, with the same 15-second deadline.

This restart point is between requests, after a completed preparation response;
it does not exercise interruption inside the final commit. The Postgres
concurrency lane runs a 64-version isolated case and checks that restart and
cold recovery were reached. Separate disconnect fixtures cover uncertain commit
outcomes. The fixture serializes parent database writes with completed server
requests; it assumes the server has no detached database writes. Later authored
mutations can reuse server caches until the next restart; revoked-reader and
cold-recovery phases each start a fresh server.

The isolated metrics include server-side caches, database adapters and the
loopback deadline proxy, excluding the SDK client and fixture objects. They
record sampled peaks and initial/final RSS and JavaScript heap after explicit GC
for each server process. RSS includes native allocations and need not shrink
after GC; neither a short run nor one allocator sample proves a universal memory
bound. A diagnostic invocation from [`packages/api`](../../packages/api/) is:

```sh
API_DATABASE=postgres DATABASE_URL=postgres://localhost:5432/<fixture-db> \
  PRINCIPAL_HISTORY_ISOLATED_SERVER=1 PRINCIPAL_HISTORY_THROUGH_VERSION=128 \
  bun test test/slow/principalHistoryAvailability.test.ts
```

Use a dedicated fixture database. Omit `PRINCIPAL_HISTORY_THROUGH_VERSION` for
the full 16,384-version case.
