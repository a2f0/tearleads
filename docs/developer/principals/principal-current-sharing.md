# Current policies during container sharing

The [Containers](../../subsystems.md) workflows read [verified
histories](./principal-history-recovery.md) for duplicate-share
[epoch](../../glossary/keys.md#epoch) checks, group-share planning,
[grant](../../glossary/access.md#grant) minting, and current-grant confirmation.
These reads discover the signed
[organization](../../glossary/principals.md#organization) directory, verify its
[Admins](../../glossary/principals.md#organization-admins-group) reference, and
select the group's exact directory [head](../../glossary/sync.md#head). They do
not require the reader to be a group administrator; authoring a new group grant
has a separate authority check.

To share a folder with a group, the page names the folder, the group, the access
level and the name by which the user chose the group. The engine reads the rest
itself, and starts over if somebody else changes the organization or the folder
in the meantime. It compares the chosen name with the name in the group's
verified metadata before anything is shared, letter by letter. For Admins and
Members the organization's signed directory says which group it is, and no other
group is accepted under those two names. If the name differs, nothing is sent,
and a [security
incident](../../security-guarantees/identity-and-policy.md#local-security-incident-detection)
is recorded. The
[container](../../glossary/access.md#container) projection is verified against
the group's policy before its grants are inspected; a projection with user
grants only cannot confirm a group grant.

A group's history is read [together with the organization's directory and
Admins](./principal-history-recovery.md#organizations-and-groups). A history
that cannot be read, or that fails a check, refuses the share.

An existing signed grant can be wrapped by a container administrator without
group or organization administration rights: only the folder is changed then, and
nothing is sent if the folder names the group already. A missing or changed
grant is authored as a [change of the group](./principal-current-mutations.md),
which checks fresh administrative authority. The planner repairs stale
ancestors, selects the historical citations needed by each container, and
preserves retained recipient envelopes. The compound commit goes through the
durable [mutation
journal](./principal-policy-outcomes.md#durable-principal-requests).

The engine's tests cover the comparison of the name and the choice between an
existing and a new grant
([`tests_remote_org_group_share_by_intent.rs`](../../../packages/core/crates/tearleads-runtime/src/org/groups/tests_remote_org_group_share_by_intent.rs)).
The SDK's tests cover what the page asks for and how it reads the answer
([`engineContainerShareWorkflow.test.ts`](../../../packages/client-sdk/src/engine-workflows/org/engineContainerShareWorkflow.test.ts)).
