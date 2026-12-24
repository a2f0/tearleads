# Authoring from current principal policies

The mutation primitives accept current artifacts with their verified policy,
without manufactured predecessors. Before built-in member addition/removal and
group [grant](../../glossary/access.md#grant) revocation, the engine [verifies
the histories](./principal-history-recovery.md) of the [current
policies](./current-principal-consumers.md) that they build on. The exact
[compound receipt](./principal-policy-outcomes.md) settles the change.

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

These preparation helpers do not advance checkpoints. To change a group, the SDK
names only the change: a folder to share with it or to take away from it, a
person to let in or take out, the name of a new group, or a group to delete. The
engine reads the policies itself, first the organization's, then those of the
groups as the signed directory names them
([`group_change_reads.rs`](../../../packages/core/crates/tearleads-engine/src/admin/group_change_reads.rs)).
A deletion changes only the directory, so it reads the policies of the
organization and of Admins, and not the group. A removal reads the keys of
whoever stays, and not those of the person who leaves. Before the engine reads
the keys of somebody who is to join, it checks
[who vouches for them](../client-sdk/trusted-user-identity.md).
A history that cannot be read, or that fails a check, ends the operation before
anything is sent. The engine saves each history that it has verified, together
with its checkpoint.

When the server has acknowledged a change,
[`commands_remote_org_policy_persist.rs`](../../../packages/core/crates/tearleads-engine-wasm/src/commands_remote_org_policy_persist.rs)
saves the policies that this device has signed, with their checkpoints, in one
step: those of the groups, and the organization's, which names them. It saves
nothing if the server acknowledged another state than the signed one, and not
the organization's policy without those of all groups in the change. A policy
whose previous state the device does not hold is left out, and the next read
asks the server for it.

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
`directoryAndGroups`. The receipt is `null` if the person was in the group, or had
left it, already. The group result of `revokeGrant` returns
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
without loading the deleted group's history. It refuses deletion of either
reserved group, checks the exact response target and artifacts, and retains the
directory successor. Unresolved earlier compound policy work blocks discovery.
Creation and deletion share the durable organization mutation lane with
membership changes; a lost acknowledgement is recovered using the exact
authenticated authored request.

## Group creation

The SDK names only the new group. The engine recovers the current directory and
the policies of all groups in it, and checks the signing administrator. It asks
the server for the organization's metadata container, whose key seals the name,
and only for a folder that the signed policy of Admins lists. What this device
stores about folders says merely which of them to ask for
([`metadata_container.rs`](../../../packages/core/crates/tearleads-engine/src/admin/metadata_container.rs)).

It then opens the signed name of every other group and sends nothing if one of
them has the wanted name. Upper and lower case, spaces, the composition of
accents and full-width letters make no difference, and the names of the two
built-in groups are always taken
([`group_name_in_use.rs`](../../../packages/core/crates/tearleads-engine/src/admin/group_name_in_use.rs)).
A name that cannot be opened does not count, as nobody can read it.

The engine authors a genuine version-one group and one directory successor, then
checks the returned target, key fingerprint and exact acknowledgement. If somebody
else has changed the organization in the meantime, it starts over with the newer
directory, which includes the check of the name.

The new group's first state is saved in one step with the directory successor
that names it. Unknown creation outcomes stay in the journal until an exact
acknowledgement is verified or the host explicitly stops retrying.

Membership and directory mutations share the pending-work, directory and Admins
authorization checks. Verified observed heads can advance local [rollback
checkpoints](../../security-guarantees/boundaries.md#rollback-and-split-view)
even when a requested deletion is refused. Deleting a group preserves its
rollback checkpoints and historical encrypted artifacts; it does not erase local
grants. Later access still requires a live directory citation and verified
[container](../../glossary/access.md#container) authorization. A deleted group's
retained artifacts are not reclaimed.
