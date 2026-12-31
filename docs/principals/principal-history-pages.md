# Incremental principal-policy verification

This document covers the paged crypto verifier and the API's durable verified
progress. See [principal-policy history
transport](principal-history-transport.md) for the HTTP wire contract,
preparation continuations, mutation acknowledgements and durable client
recovery.

[`createPrincipalPolicyHistoryVerifier`](../../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistory.ts)
in `@tearleads/crypto` verifies a signed [principal
history](../glossary/principals.md#principal-policy-state) from genesis in
successive pages. It shares the full-history verifier's commitment, identity,
signer-authorization, transition, and signature checks. The caller supplies the
authenticated signer keys and any already verified external authority for each
page.

An append contains one to 128 entries. The verifier owns its inputs before
asynchronous work, stages all checks, and publishes progress only when the whole
page succeeds. A rejected page can be corrected and retried. Concurrent appends
and finishing during an append [fail closed](../glossary/access.md#fail-closed)
with `invalid_shape`; that code can also describe malformed page data. Pages
must be contiguous; duplicate, skipped, wrong-principal, and forked successors
are rejected.

A page's rules run in `@tearleads/core`
([`verify_history_page`](../../packages/core/crates/tearleads-core/src/keying/principal/history/page.rs)):
the signer keys, the external authority, each entry and its link, the retained
references, the local checkpoint, and what an accepted page adds to the index
and to the recorded signers. The verifier object, its state between pages, and
the signature checks stay in `@tearleads/crypto`, which hands the core what the
page is accepted behind and publishes nothing the core answers before the
page's last signature passes. A page longer than one keying request (512 KiB)
crosses in runs of its entries and is refused in the order a single request
refuses it. Entries, transition diffs, external authorities, and signer keys
that do not fit a single request stream through `StepPrincipalPolicy` into
detached handles via
[`principalPolicyHistoryPageDetached.ts`](../../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistoryPageDetached.ts),
so every page still verifies inside `@tearleads/core`.

Between pages it retains an index frontier (at most 53 hashes), the latest
checked entry, the most recent external admin citation, the observed
[local-checkpoint](../glossary/sync.md#checkpoint) hash and entry, and explicitly
requested historical entries. A page conflicting with the local checkpoint is
rejected after its signatures pass, before publishing its progress. Uncited
states preserve the prior external-admin citation, so a later page cannot roll
authority back. A successful `finish(expectedHead)` requires the exact current
[head](../glossary/sync.md#head), including its key
[epoch](../glossary/keys.md#epoch) and fingerprint, and connection to the
optional local checkpoint. Returned entries are readonly copies; mutating them
cannot change verifier progress. The verifier may continue after a successful
finish to observe exact intermediate heads.

[`VerifiedPrincipalPolicyHistory`](../../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistoryTypes.ts)
is not a full snapshot. On `finish`, its `retainedEntries` contains reached
requested entries, the reached local checkpoint, and the current entry, ordered
by version. Do not index it by version or treat it as complete history. Each
verifier accepts up to 128 distinct reference versions; checkpoint retention
adds at most one entry. The factory throws
[`KeyingVerificationError`](../../packages/crypto/src/keying/core/verificationError.ts)
for invalid scope, checkpoints, or references. Its `append` and `finish` methods
return results. These batch/retention limits impose no lifetime version limit;
callers can process more references in successive batches.

## Index proofs

An accepted append also returns content-addressed `indexNodes`. These are
untrusted proof material for a Merkle index whose leaves bind each accepted
entry's six head fields and exact signature bytes. Only accepted pages advance
the private root. The node-hashing and inclusion-proof routines are shared with
the
[transparency tree](../keying-design/verification.md#transparency-and-checkpointing);
the principal-history leaf has a separate hash domain. This does not introduce a
transparency authority, witness or gossip dependency.

[`createPrincipalHistoryIndexProof`](../../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistoryIndex.ts)
reads at most one node per tree level from a caller-owned node store. It
validates every node's hash while constructing a proof.
`resolvePrincipalHistoryIndexProof` also returns the signature-bound leaf hash
for exact entry lookup.
[`verifyPrincipalPolicyHistoryReferences`](../../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistoryReferences.ts)
checks up to 128 requested entries against the private root of an issued history
capability. It checks their head fields, signed-state hash, projection and
[grant](../glossary/access.md#grant) commitments, and proof position/size; it
does not repeat signature verification. An independently signed fork is
insufficient: the exact entry must belong to this accepted prefix. Proof paths
have at most 53 hashes. These checks run in `@tearleads/core` too
([`verify_history_references`](../../packages/core/crates/tearleads-core/src/keying/principal/history/references.rs)),
as many entries to a request as fit one.

Successful selection returns a new capability containing only those references
and the current entry, replacing any retained checkpoint. The optional
`checkpointReference` adds its proof without consuming the 128-reference budget;
supply it when admission needs the checkpoint. Changing selections needs no
replay. For reuse, export progress with an empty retained-reference selection,
then select references after finishing. The progress input binding itself still
requires exact normalized inputs on restoration.

Callers persist returned nodes alongside accepted progress; missing nodes
require rebuilding proof material from verified pages. Node rows cannot
establish a trusted root, and public result-field edits cannot replace the
private root. The frontier uses logarithmic verifier memory; retaining nodes for
every observed prefix can use O(N log N) storage. This component does not prune
that store.

The entry budget bounds history depth per append, not the size of one signed
projection or grant set. Transport code must bound serialized bytes, dependency
work, and concurrency. External authority must already be authenticated by the
caller; supplying a projection from an untrusted page does not establish that
its signer is an [admin](../glossary/principals.md#organization-admins-group).
This API does not verify encrypted payloads or
[member key envelopes](../glossary/keys.md#member-envelope), and its result cannot
stand in for a verified full keying bundle.

## Current artifacts

[`verifyPrincipalPolicyCurrent({ current, history })`](../../packages/crypto/src/keying/principalPolicyCurrent/principalPolicyCurrent.ts)
checks current payload and member envelopes against a successfully finished
history. It also checks the current projection, grants, header hash, and exact
accepted signature bytes. Like `verifyPrincipalPolicyBundle`,
`verifyPrincipalPolicySnapshot`, and principal membership/reference resolution
([`reference.rs`](../../packages/core/crates/tearleads-core/src/keying/principal/policy/reference.rs)),
these rules run inside `@tearleads/core`, streaming oversize payloads, member
envelopes, projections, grants, transition diffs, external authorities, and
signer keys through `StepPrincipalPolicy`
([`principalPolicyArtifactStreamCrossing.ts`](../../packages/crypto/src/keying/principalPolicy/principalPolicyArtifactStreamCrossing.ts)).
The distinct result type,
[`VerifiedPrincipalPolicyCurrent`](../../packages/crypto/src/keying/principalPolicy/principalPolicyTypes.ts),
exposes only `retainedHistory`. It cannot be passed to full-history policy
consumers. Authorization helpers accept the separate
`PrincipalPolicyAuthorization` union and resolve only exact current or
explicitly retained citations. A historical membership citation does not restore
current access after revocation.

Consumers must request any checkpoint or historical references they need, and
select retained entries by version. They must not infer invariants over omitted
entries from this subset. The verifier uses a private snapshot of the issued
history capability; serialized copies and edits to its public fields cannot
substitute a different verified prefix. The live history capability belongs to
one loaded copy of the crypto package; another bundled copy cannot consume it.
Across runtimes or workers, export and authenticate progress through restore
instead of passing a serialized result.

## Saved progress

The verifier can export its accepted private state with
`exportProgress({ localKey, context })`. `localKey` must be a private 32-byte
key controlled by the local verifier; a client must never obtain it from the
API. The implementation derives a key per normalized binding with HKDF-SHA-256
and encrypts the snapshot with AES-256-GCM and a fresh random nonce. Its
authenticated data binds the verification revision, local operation context,
principal scope, local checkpoint, and requested references. The snapshot
preserves the predecessor, authority citation, checkpoint connection, retained
entries, and index frontier. The frontier's shape must match the accepted prefix
length. Saved progress uses the v3 format; progress in any other format is
discarded and history is reverified.

[`restorePrincipalPolicyHistoryVerifier(input, savedProgress, protection)`](../../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistory.ts)
returns a verifier only after authenticating and checking the saved state. It
requires the same normalized input and protection context used for export. Only
protocol fields are saved; checkpoint metadata and reference ordering do not
affect the binding. A changed checkpoint, scope, reference set, context, or key
refuses resumption; callers can verify signed pages again from genesis. Losing
or rotating the protection key has the same safe fallback. Changing accepted
verification rules requires bumping
[`PRINCIPAL_HISTORY_VERIFICATION_REVISION`](../../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistoryPage.ts)
next to the page verifier so earlier attestations are retired. A caller whose
[identity trust policy](../developer/client-sdk/trusted-user-identity.md)
changes retrospectively must also change its context or key. Ordinary membership
removal does not erase historical authorization; current authorization is
checked anew. This is the local verifier reusing its own checked history, not
accepting a remote checkpoint as evidence of an omitted prefix.

Export refuses an in-flight append. Once export captures an accepted prefix,
later appends cannot change it while encryption is running. Partial progress can
be saved before reaching an existing checkpoint, but `finish` continues to
refuse a prefix below that checkpoint. Only successful `finish(expectedHead)`
can establish the requested head; saving progress does not publish a new trusted
application checkpoint or authorize a mutation.

Authenticated progress does not by itself prevent replay of an older saved
prefix under the same inputs. The caller owns durable key custody, byte limits,
atomic storage of staged evidence and progress, and ordering concurrent writes.
It must bind its local context to the intended operation and recheck the latest
trusted checkpoint before publishing results. If that checkpoint changed during
a suspended operation, the caller must resolve the new input before resuming.
Persisted records and cryptographic progress must not be promoted independently.

## Regressions and models

The crypto regressions exercise page failure, input ownership, signatures,
predecessors, authorization, key rotation, grant commitments, external
authority, and checkpoints. The [page
model](../../formal/tla/container-keying/PrincipalHistoryPages.md) checks atomic
progress publication and authority retention with negative controls. The default
availability test crosses two full pages, exports and restores between pages,
and retains only the current entry. Run
`bun run --cwd packages/crypto test:principal-history` for the same streaming
check through version 16,385. This crypto-only check does not replace the API's
full revocation and recovery scenario in the [HTTP acceptance
evidence](principal-history-acceptance.md).

The [resumption model](../../formal/tla/container-keying/PrincipalHistoryResume.md)
checks that an authenticated restore preserves the checked prefix, its binding,
and the authority citation. It assumes the local key remains private and does
not model database transactions or HTTP request deadlines.

## API verified progress

Principal HTTP endpoints use preparation continuations, paged reads and compact
mutation acknowledgements. Built-in SDK consumers [verify each history and save
it](../developer/principals/principal-history-recovery.md); submitted requests
use a signed operation journal and exact receipts.

The API
[`readPrincipalHistoryPage`](../../packages/api/src/access/shared/internal/principals/principalHistoryPage.ts)
reader selects at most 100 state rows per query, with explicit principal scope
and lower/upper version bounds; each row carries its committed container-grant
set, so a page adds one membership query and no grant query. Its
`listPrincipalStateHistory` collector fixes the upper bound to the requested
head, then reads successive pages and rejects a missing version. Other history
readers have their own query bounds. The collector still returns the complete
array; these query bounds alone do not bound response bytes, total retained
memory, or work per HTTP request.

The API stores authenticated prefix progress in `principal_history_progress`.
The private server key, verification revision, policy/strict-Admins mode, and
scope bind each record. API preparation uses an empty retained-reference
selection so a different requested citation reuses the same verified prefix.
Lookup columns are untrusted hints; restoration authenticates the exact saved
head and rechecks its final stored state, projection, grants, and signer
identity. Changed rules or keys start verification again. Different protection
generations have separate unique rows, so processes using different keys do not
overwrite each other's progress. Transactions buffer hints and publish them
after success in autocommit upserts of at most 100 rows, written in key order,
so concurrent publishers lock shared hint rows in the same order and cannot
deadlock. Organization purge deletes the progress rows of the organization and
of every group it had, found through their tombstones, in its own transaction;
it verifies no history, so it has no hints to publish afterwards. Hash-addressed
index nodes and the tombstones stay. A verifier that started before the purge
can still publish a row after it; such a leftover is only an unused cache.
Group deletion keeps a group's rows: its signed states stay for terminal
proofs, whose verification still resumes from them.
Publication failures are reported without changing the
transaction result. Rolled-back hints are discarded; conditional deletion of an
invalid hint can run after rollback. Savepoint effects wait for the outer
transaction to finish. Index nodes are published before progress that uses them.
Publication is awaited after locks are released and adds storage latency to the
transaction's response. Since a transaction that reads hints never writes them
itself (only organization purge, which reads none, deletes them), it reads each
stored hint once per scope and version bound and reuses that row; every use
still restores it and rechecks the saved head.

The `principal_history_index_nodes` table stores untrusted proof material keyed
by hash. A selection reads its older cited entries as one set, then a
logarithmic inclusion proof for each, and checks both against the private root
from the locally restored verifier. A changed entry or signature fails
verification. Missing or corrupt nodes trigger a rebuild from signed history;
each recovery attempt removes at most 32 oldest progress hints from the matching
scope and protection generation. Transaction-local resets can rebuild
immediately, but publish rebuilt nodes and progress only after a successful
outer commit. Cache loss costs verification work and never supplies authority or
requires a principal repair write. These tables have no automatic pruning
policy. Storage grows with retained evidence; unreachable nodes, superseded
hints and old protection generations may also remain. Request-level continuation
does not establish a disk quota
([open bounds](../limits-soft.md#open-bounds)).

A request that cites several principals, such as an organization's policy
history page, reads all their hints, cited entries, and index nodes together
inside its transaction. One statement covers up to 100 hints, 100 entries, or
128 nodes, so the number of statements follows the longest cited history rather
than how many principals are cited. These rows are untrusted like any other
read: each history is still verified alone, in citation order, reads for itself
whatever the batch lacked, and raises its own error.

Preparation shares a preferred 32-entry, 2 MiB, five-second budget across a
policy and its authority dependency. At least one entry can advance even if it
exceeds the preferred byte/time budget; discovering an unresolved dependency can
also inspect one parent entry. These are scheduling targets, not strict bounds
on total request memory or elapsed time. Proof selection and cache maintenance
add work outside that accepted-entry budget. Principal HTTP handlers move cold
preparation outside the final transaction and across requests. Internal
collectors used explicitly outside that bounded execution context can still
return complete arrays. They are not used to deliver HTTP policy history or by
built-in runtime recovery.

[Current authorization](../developer/principals/current-principal-consumers.md)
consumes
[`PrincipalPolicyAuthorization`](../../packages/crypto/src/keying/principalPolicy/principalPolicyTypes.ts)
and explicitly retained historical citations. More than 128 required citations
are verified in separate batches, each ending at the same exact current head.
Every batch proves inclusion in that verified history without replaying its
signatures. Current payloads, member envelopes, and applicable external Admins
artifacts are checked from storage before use. Current membership still controls
live access, even when a historical citation includes a removed member.

[Container KEK](../glossary/keys.md#container-kek) verification also retains citations
from historical wrap [manifests](../glossary/access.md#access-manifest). A
carried wrap can cite a manifest whose other grants name older principal heads,
even when the current access path has already advanced those citations.
Historical event and wrap authorization uses
[`VerifiedPrincipalPolicySelection`](../../packages/crypto/src/keying/principalPolicy/principalPolicyTypes.ts):
public signed entries selected from a locally verified prefix, with proofs for
every requested citation. It needs no payload, member envelopes, or live group
record. Cold historical prefixes yield to the same preparation mechanism. This
type cannot substitute for complete snapshots or current keying artifacts.

Full-history responses use
[`verifyPrincipalPolicyBundleAgainstHistory`](../../packages/crypto/src/keying/principalPolicyHistory/principalPolicyBundleHistory.ts)
before serving reread rows. It owns the bundle, checks current artifacts,
normalizes every historical entry, and recomputes the index root against the
private verified history capability. This detects replaced historical signatures
or projections after progress was saved, without replaying signatures. The
complete response still requires linear hashing and retained memory in internal
bundle collectors. Principal GET instead uses verified page selections. The
128-state index batches do not impose a lifetime history limit.
