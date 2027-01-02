# Authoring from current principal policies

The engine authors every change of a group, together with the entry of the
[organization](../../glossary/principals.md#organization)'s directory that goes
with it. It builds on the [current policies](./current-principal-consumers.md)
whose [histories it has verified](./principal-history-recovery.md). The exact
[compound receipt](./principal-policy-outcomes.md) settles the change.

[`author_group_commit`](../../../packages/core/crates/tearleads-engine/src/admin/group_commit.rs)
signs all policies of a change together: the next one of the group, the entry in
[Members](../../glossary/principals.md#organization-members-group) that a new
person may need, and the directory with the new
[heads](../../glossary/sync.md#head). It reads the current policies from the
local store, which holds only what this device has verified or signed, and finds
each by its state hash: the caller names the organization's, and the signed
directory names the groups'. It does not use the network.

[`sign_principal_policy_request`](../../../packages/core/crates/tearleads-engine/src/admin/policy_mutations.rs)
derives the roots that a state commits to from its members,
[grants](../../glossary/access.md#grant), payload and
[member envelopes](../../glossary/keys.md#member-envelope), and signs the state.
It refuses to follow a state if this device has verified a newer one. The API
verifies the request again and commits it against the current policy heads.
[`assert_principal_policy_mutation_receipt`](../../../packages/core/crates/tearleads-engine/src/admin/policy_mutations.rs)
then compares the head in the answer with the one that was signed.

To change a group, the SDK names only the change: a folder to share with it or to
take away from it, a person to let in or take out, the name of a new group, or a
group to delete. The engine reads the policies itself, first the organization's,
then those of the groups as the signed directory names them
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
[`commands_remote_org_policy_persist.rs`](../../../packages/core/crates/tearleads-runtime/src/org/commands_remote_org_policy_persist.rs)
saves the policies that this device has signed, with their checkpoints, in one
step: those of the groups, and the organization's, which names them. It saves
nothing if the server acknowledged another state than the signed one, and not
the organization's policy without those of all groups in the change. A policy
whose previous state the device does not hold is left out, and the next read
asks the server for it.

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
