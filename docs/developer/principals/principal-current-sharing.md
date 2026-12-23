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

The chosen name is compared with the name in the group's verified metadata
before anything is shared. For Admins and Members the organization's signed
directory says which group it is. The
[container](../../glossary/access.md#container) projection is verified against
the group's policy before its grants are inspected; a projection with user
grants only cannot confirm a group grant.

A group's history is read [together with the organization's directory and
Admins](./principal-history-recovery.md#organizations-and-groups). A history
that cannot be read, or that fails a check, refuses the share.

An existing signed grant can be wrapped by a container administrator without
group or organization administration rights. A missing or changed grant is
authored as a [change of the group](./principal-current-mutations.md), which
checks fresh administrative authority and the chosen encrypted name again. A
concurrent rename therefore refuses the grant. The planner repairs stale
ancestors, selects the historical citations needed by each container, and
preserves retained recipient envelopes. The compound commit goes through the
durable [mutation
journal](./principal-policy-outcomes.md#durable-principal-requests).

The SDK's tests cover the comparison of the name and the choice between an
existing and a new grant
([`engineContainerShareWorkflow.test.ts`](../../../packages/client-sdk/src/engine-workflows/org/engineContainerShareWorkflow.test.ts),
[`engineGroupGrantCommit.test.ts`](../../../packages/client-sdk/src/engine-workflows/org/engineGroupGrantCommit.test.ts)).
