# Authoring from current principal policies

The mutation primitives accept current artifacts with their verified policy,
without manufactured predecessors. Built-in member addition/removal and group
[grant](../../glossary/access.md#grant) revocation require
[paged current-policy recovery](./current-principal-consumers.md) and
[private history custody](./principal-history-recovery.md#key-custody). They
retain the exact [compound receipt](./principal-policy-outcomes.md) before
acknowledging container plans. Missing custody refuses the operation before
dispatch.

[`verifyPrincipalPolicyCurrentSuccessor`](../../../packages/crypto/src/keying/principalPolicyCurrent/principalPolicyCurrentSuccessor.ts)
verifies exactly one signed successor of a
[`VerifiedPrincipalPolicyCurrent`](../../../packages/crypto/src/keying/principalPolicy/principalPolicyTypes.ts)
issued by the local crypto verifier. It checks scope, consecutive version and
predecessor hash, signing identity, authorization, key rotation,
projection/grant commitments, payload and
[member envelopes](../../glossary/keys.md#member-envelope). The caller supplies
trusted signing keys and already verified external authority. A server-provided
[head](../../glossary/sync.md#head) or a serialized copy of a policy is
insufficient: recover and verify history locally before using this operation.

The verifier privately retains the last accepted external-authority citation,
even when later entries omit that citation and it is absent from the selected
history. A successor cannot cite an older
[Admins](../../glossary/principals.md#organization-admins-group) head by following
an uncited state. History reference selection preserves this private value.
Public result fields and inputs can be inspected, but modifying them cannot
replace the privately owned predecessor or its remembered authority. Inputs are
owned before asynchronous verification.

A successful result retains only its direct predecessor and successor. Repeated
calls do not accumulate complete history. This result does not advance durable
[checkpoints](../../glossary/sync.md#checkpoint), publish a resumable prefix, or
prove arbitrary older citations. Callers must retain or recover the evidence
those operations need and apply the atomic checkpoint and acknowledgement rules;
in particular, admit the acknowledged successor before another mutation. A
checkpoint older than the retained predecessor needs additional verified
history; the two-entry result alone cannot advance it.

The SDK request builders can accept this verified current evidence and a lifetime
guard.
[`verifyPrincipalPolicyCurrentMutation`](../../../packages/crypto/src/keying/principalPolicyCurrent/principalPolicyCurrentMutation.ts)
binds the group's artifacts to the crypto verifier's private snapshot and checks
the next signer at the selected external authority, including its remembered
authority floor. Copied public verification objects are refused. Builders own
mutable inputs before yielding, check the supplied local checkpoint and signer
authority, and refuse to return a signed request after expiry. The full-bundle
variant still performs complete bundle verification. These checks authorize
construction of a request; the API must independently verify it and commit
against its current policy heads.

The internal preparation and state-acknowledgement helpers also accept verified
current evidence. They verify a single group or
[organization](../../glossary/principals.md#organization) successor with trusted
signer keys and the selected external authority, retaining the direct
predecessor and successor. An acknowledgement must match the exact authored
signed state, including its signature; a claimed matching hash is insufficient.
Mutable request and response inputs are copied before verification yields, and an
expired operation cannot return accepted evidence. A supplied durable pin must
be covered by this pair; an older pin requires additional verified history.

These preparation helpers do not advance checkpoints. The built-in mutation
context recovers pending journal work first, verifies the exact directory, strict
Admins and group heads, and admits their checkpoints together. A private lease
and generation guard enclose planning, dispatch and acknowledgement; escaped
reference-selection or retention callbacks expire when the operation returns.
Best-effort
[descendant recitations](../../security-guarantees/access-and-content.md#held-descendant-re-citation)
run only after exact durable acknowledgement and follow the session lifetime, so
releasing private-key custody does not cancel that post-commit work. A session
change still stops it.

[`retainAcknowledgedPrincipalCurrents`](../../../packages/client-sdk/src/workflows/organizations/principalMutations/retainAcknowledgedPrincipalCurrents.ts)
provides the atomic retention primitive for advanced hosts. Each
[`AcknowledgedPrincipalCurrentInput`](../../../packages/client-sdk/src/workflows/principals/acknowledgements/acknowledgedPrincipalCurrents.ts)
supplies the exact authored request and complete receipt, plus the same recovery
scope, local key, verification mode and authenticated authority loader used for
its predecessor. Before submission, call
[`captureAcknowledgedPrincipalPredecessor`](../../../packages/client-sdk/src/workflows/principals/acknowledgements/acknowledgedPrincipalPredecessor.ts)
with that recovery context and keep its sealed result in the required
`predecessor` field. The predecessor must have a durable checkpoint and an
authenticated completed
[prefix](../../principals/principal-history-pages.md#saved-progress) at capture
time. Built-in mutation leases capture this evidence before calling the
authoring and dispatch callback. This function does not fetch policy history or
send a mutation; trusted signing identity or authority resolution may perform
their own reads.

It restores the authenticated verifier, checks the complete receipt and signed
successor, then stores a single evidence entry and its index nodes. All
supplied policies' artifacts, progress and checkpoints are published in one
guarded SQLite transaction. The transaction rechecks the latest pins and
compares the saved prefix with the authenticated snapshot used for
reconciliation. If a reader has already recovered the receipt or a descendant,
retention proves the exact receipt and durable checkpoint against the newer
private history root. It preserves the newer prefix and pin while atomically
retaining the receipt and retirements. Overlapping identical acknowledgements
succeed without resubmitting HTTP. Local CAS losses allow up to eight
publication attempts (seven retries), then return an ordinary retryable error.
A newer pin admitted by other verified evidence, such as a
[document purge proof](../../sync/document-purge-verification.md), without a newer
prefix in this scope is also an ordinary retryable error rather than an
integrity failure for a receipt that extends an existing head. A later scoped
read supplies the missing ancestry, after which the host can retry retaining the
same receipt. A pin alone cannot distinguish an honest successor from a fork;
both defer until scoped history proves receipt membership. A genesis receipt
still refuses any pin. Missing pins, equal-version conflicts, forks proven by
scoped history and tampered evidence still fail; no exception handler treats
verification failures as successful races. Optional grant retirements must refer
to an included policy's signed current or predecessor grants; the exported
[`AcknowledgedPrincipalCurrentRetirement`](../../../packages/client-sdk/src/data/persistence/principalCurrentAcknowledgementPersistence.ts)
type describes those inputs. When a batch contains groups, it must also contain
their directory receipt, whose signed descriptor binds each group's exact
acknowledged head.

Completed exact-head stages retain earlier encrypted envelopes when the reusable
prefix advances. If only a completed prefix survives for the predecessor, its
authenticated artifacts are saved as a completed stage in the same transaction.
Publication retains the current completed stage and its newest completed
predecessor; see [cache retention](principal-history-cache.md) for stage
pruning, the encrypted key-candidate archive and offline availability. Current
wire artifacts never contain manufactured `previousStates`.

[`selectPrincipalPolicyCurrentPredecessorReferences`](../../../packages/crypto/src/keying/principalPolicyCurrent/principalPolicyCurrentPredecessorReferences.ts)
combines a privately verified successor with selected citations from its exact
private predecessor. Scope, consecutive version and predecessor hash must match.
It retains at most 128 requested citations plus the predecessor/successor pair,
preserving successor membership and its private authority cursor. Copies and
mutated public artifacts cannot supply evidence. Container rematerialization
selects only each path's citations, including carried descendant
[rekeys](../../glossary/keys.md#rekey). Planning never admits a speculative
successor; served historical references still resolve to acknowledged policies.

`Organizations.addUserToGroup` and `removeUserFromGroup` return
[`OrganizationGroupMutationResult`](../../../packages/client-sdk/src/client/organizations/organizationsTypes.ts),
carrying `receipt` (`OrganizationGroupMutationReceipt`) and the reconciled
`directoryAndGroups`; the group result of `revokeGrant` returns
`OrganizationGroupMutationReceipt` directly. The receipt carries the committed
head, its server-assigned `createdAt` and container receipts; the SDK rebuilt
and retained the current artifacts from its authored request after the head
matched. Built-in group sharing uses the same verified-current and
durable-receipt flow. Explicit standalone full-bundle utilities retain their
complete-bundle contracts; the runtime never selects them as a fallback.

Mutation builders clear their owned signing-key copies on success and failure;
member addition also clears its temporary encapsulation secret. Caller-owned
key buffers remain unchanged.

## Directory deletion

Built-in group deletion recovers the current directory and strict Admins
evidence, checks the signing administrator, and signs the directory successor
without loading the deleted group's history. It refuses deletion of either reserved
group, checks the exact response target and artifacts, and retains the directory
successor under the original identity/database lease. Unresolved earlier compound
policy work blocks discovery. Private custody is required. Creation and deletion
share the durable organization mutation lane with membership changes; a lost
acknowledgement is recovered using the exact authenticated authored request.

## Group creation

Built-in creation recovers current directory and strict Admins authority, checks
the signing administrator, and compares decrypted signed names for every group
in that directory. Name encryption reuses the selected authority's metadata-root
verification. It authors a genuine version-one group and one directory successor,
then checks the returned target, key fingerprint and exact acknowledgement.

An `initialGroup: true` retention entry verifies the genesis signature and its
Admins authority rather than inventing a predecessor. Its authenticated history
index, private progress, current artifacts and first checkpoint publish in the
same guarded transaction as the exactly binding directory receipt. An existing
prefix or conflicting checkpoint is refused. Failure on either side rolls back
both publications. Expiry during planning prevents dispatch; expiry after the
response prevents local publication. Unknown creation outcomes retain their
authenticated journal entry until an exact acknowledgement is verified or the
host explicitly stops retrying.

Membership and directory mutations share the private lease lifetime and the
pending-work, directory and Admins authorization checks. Verified observed heads
can advance local [rollback
checkpoints](../../security-guarantees/boundaries.md#rollback-and-split-view)
even when a requested deletion is refused. Deleting a group preserves its
rollback checkpoints and historical encrypted artifacts; it does not erase local
grants. Later access still requires a live directory citation and verified
[container](../../glossary/access.md#container) authorization. A deleted group's
retained artifacts are not reclaimed.
