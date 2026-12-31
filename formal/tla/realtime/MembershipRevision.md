# Membership list revision

[MembershipRevision.tla](./MembershipRevision.tla) models how a client brings
its [membership list](../../../docs/principals/organization-memberships.md#membership-list)
up to date on each connect without reading a list that did not change. The
list carries a revision; a client names the revision it holds on its
declaration, and the acknowledgement answers with the user's current one
([membership list revision](../../../docs/developer/api/realtime-hints.md#membership-list-revision)).

| Model action or predicate | Production implementation |
| --- | --- |
| `Change` | `updateOrganizationMembership`, `requestOrganizationLeave` and `withdrawOrganizationLeaveRequest` commit and then publish `organization_memberships_changed`; a `Members` enrollment publishes `shared_with_you`; a removal publishes no user-scoped hint |
| `Routed` / `Open` | `WsEventRouter.open` indexes the socket by user before the gateway handles any of its messages, and `recipientsForHint` routes user-scoped hints through that index |
| `Declare` | [`RealtimeController.send_container_decl`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime_hints.rs) names `RealtimeController.applied_memberships_revision` in `organizationMembershipsRevision` on the full `known_containers` declaration |
| `ReadRevision` | [`createDeclaredMembershipsRevisionReader`](../../../packages/api/src/realtime/organizationMembershipsRevision.ts) calls `readOrganizationMembershipsRevision` on the declaring socket's queue in `ContainerInterestAuthorizer.apply`, ahead of authorization, only for a declaration that names a revision; a failed or slow read answers with none |
| `Acknowledge` | `installDeclaration` sends `known_containers_ack` with `organizationMembershipsRevision` |
| `Deliver` | [`RealtimeController.handle_containers_ack`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime_hints.rs) compares the acknowledgement's `organizationMembershipsRevision` against `RealtimeController.applied_memberships_revision` and sets `RealtimeEffects.refresh_organization_memberships` on mismatch, while `organization_memberships_changed` and `shared_with_you` hints queue an unconditional refresh |
| `Refresh` | [`WasmSyncRuntime.try_start_background_memberships_refresh`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_memberships.rs) runs serialized through [`WasmSyncRuntime.pump_effects`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_runtime.rs) when `OrganizationMembershipsState.refresh_pending` is set and calls [`list_organization_memberships`](../../../packages/core/crates/tearleads-engine/src/admin/org/org_grants.rs); an equal acknowledgement revision leaves `RealtimeEffects.refresh_organization_memberships` false and keeps `OrganizationMembershipsState.applied` |
| `FinishRead` | [`WasmSyncRuntime.finish_background_memberships_refresh`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_memberships.rs) puts the read list in force via `reconcile_membership_pauses_in_storage` and `WasmSyncRuntime.apply_reconciled_memberships` and holds its `OrganizationMembershipsList.revision` via `RealtimeController.set_applied_memberships_revision` |
| `Close` | The socket closes; `WsEventRouter.close` removes it from the user index, and no frame published before the next socket opens reaches the client |
| `Restart` | `OrganizationMembershipsState.applied` and `RealtimeController.applied_memberships_revision` live in memory on the runtime (`OrganizationMembershipsState.clear` and `RealtimeController.stop`), so a new scope holds no list |
| `CaptureSnapshot` | `ContainerInterestQueries.run` lets tabs of one session share a running authorization query (`canShare`), whose snapshot can predate a later tab's socket |
| `HeldListIsApplied` | `WasmSyncRuntime.try_start_background_memberships_refresh` clears `RealtimeController.set_applied_memberships_revision` before starting a read, and `WasmSyncRuntime.apply_reconciled_memberships` holds the new `OrganizationMembershipsList.revision` only once it is in force |
| `AcknowledgedClientIsCurrent` | Once `WasmSyncRuntime.finish_background_memberships_refresh` has run for the acknowledgement and for every hint, the list `WasmSyncRuntime.apply_reconciled_memberships` put in force is the server's |

The model has one user, one client and two lists, so a change away and back
returns to the first list's revision. A list stands for its own revision:
`readOrganizationMembershipsRevision` hashes the rows the list route serves,
so equal revisions are equal rows. Up to three changes and three connects
interleave with every step. Each change either publishes a hint to the sockets
routed at that moment or, like a removal, publishes none. Closing a socket
drops the frames it had not delivered. Requests the client has started still
finish after a close, and a restart discards them with the held list.

`AcknowledgedClientIsCurrent` holds for hinted changes without exception. A
removal publishes no user-scoped hint, so a client that is already connected
learns of it on its next connect, as it did when every connect read the list;
`missed` records a removal since the last read that could have seen it and
exempts exactly that state. The next acknowledgement's revision, or any read,
clears it.

Two negative controls each break one rule. `ReadAfterRouted = FALSE` lets the
acknowledgement carry a revision read before the socket was routed, as it
would if the read rode inside the shared authorization query: a change
published between that read and the socket's opening reaches no socket, the
stale revision names the list the client holds, and the client keeps it.
`CompareWhenApplied = FALSE` compares the acknowledgement's revision with the
list the client held when the frame arrived: a hint's read that finishes
first is then overwritten by the older list.

Hints lost while a socket stays open, failed reads, the client's own pause
and leave-request writes, and more than one socket or session are outside the
model. Reconnect revision matching and mismatch refreshes are covered by
[`sync_memberships_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_memberships_tests.rs)
and
[`realtimeGateway.membershipsRevision.test.ts`](../../../packages/api/src/realtime/realtimeGateway.membershipsRevision.test.ts).
