# Group references across grants and rekeys

[`PrincipalReferenceProgress.tla`](./PrincipalReferenceProgress.tla) models
group references across container grants and rekeys. A container grant or rekey
must cite the current group policy at API commit. A signed successor also
cannot roll a group's reference back below its predecessor, even when a
dishonest server serves it. With container deletion, retained signed grants do
not require a mutation of a deleted container when the group advances.

| Model action or predicate | Production seam |
| --- | --- |
| `Commit` / `EnforceCurrent` | [`assertGroupReferenceHeadsCurrent`](../../../packages/api/src/workflows/containers/mutations/shared/groupReferenceHeads.ts) compares all head fields with stored current states |
| `Progresses` / `EnforceProgress` | [`verifyContainerAccessManifest`](../../../packages/crypto/src/keying/containerAccess/containerAccess.ts), answered by the Rust core's [reference progress check](../../../packages/core/crates/tearleads-core/src/keying/container/grants/verify.rs), checks signed predecessor references |
| `AdvanceGroup` | [`applyPrincipalContainerRematerializations`](../../../packages/api/src/workflows/principals/principalContainerRematerialization.ts) updates direct grants atomically with the group |
| `Delete` / `FilterDeletedGrants` | `deleteContainer`, [`listCurrentPrincipalContainerGrants`](../../../packages/api/src/workflows/principals/principalContainerGrants.ts), [`livePrincipalContainerGrants`](../../../packages/api/src/workflows/principals/principalContainerGrants.ts) preserve history and require mutations only for live containers |
| `DeletedGrantsDoNotBlockProgress` | `applyPrincipalContainerRematerializations`, [`requireOrganizationGroupWithoutDeleteBlockers`](../../../packages/api/src/workflows/organizations/groups/groupDeletion.ts), [`assertOrganizationUsersHaveNoCurrentDirectContainerGrants`](../../../packages/api/src/workflows/organizations/roster.ts) ignore retired grants |
| `VerifySuccessor` | [`verifyContainerAccessManifest`](../../../packages/crypto/src/keying/containerAccess/containerAccess.ts) applies reference progress during read verification |

The configuration contains one granted container and one initially ungranted
container, with group versions bounded at three. Zero means no group grant.
Disabling API currentness allows a new grant to select an old group key even
with predecessor monotonicity enabled. Disabling shared progress allows a
dishonest server's successor to move a device backward even when API commit
validation is enabled. A third negative control keeps deleted grants in the
required set and blocks group progress.

The verifier compares references to the signed predecessor, without requiring
current group membership for historical signer authorization. Honest late
delivery remains covered by `NoBrickedDevice`. This model abstracts signatures,
key bytes, and same-version hash forks; implementation tests check reference
version, key epoch, state hash, and fingerprint. Group locking is represented
by atomic commit and rematerialization actions. The SDK uses a coded missing
projection only to plan a batch; the API independently enforces the complete
live set. An unsigned omission cannot authorize skipping a live rotation.

The history comparison covers references present in consecutive signed states.
A revoked group has no successor reference to compare; a later re-grant still
passes the API's locked current-head check. This model does not represent revoke
and re-grant or freshness of a first-seen policy on a dishonest server.

## Folders left out by the client

If the server says that a granted folder was deleted, the client leaves it out of
the group's key change only with a valid signed proof. It drops the signed grant
if the signer of the deletion is still an admin there. Otherwise it keeps the
grant, and records the folder in `folders_left_out` once the change is committed
([`record_folders_without_new_key`](../../../packages/core/crates/tearleads-engine/src/admin/granted_folders.rs)).
A failed or unacknowledged commit records nothing. If the server serves the
folder again,
[`report_returned_folders`](../../../packages/core/crates/tearleads-engine/src/admin/granted_folders.rs)
records a security incident, and the folder gets a new key before this device
writes there.
[`deletedContainerGrants.test.ts`](../../../packages/api/src/routes/principals/deletedContainerGrants.test.ts)
covers rotating past a deleted container on the API. What the client keeps is
outside this model's honest-API progress abstraction. The proof has [a model of
its own](./SignedContainerDeletion.md).

The table `principal_grant_retirements` records the grants that a group gave up
explicitly
([`record_principal_grant_retirement`](../../../packages/core/crates/tearleads-client/src/repos/org/org_anchors.rs)),
and a backup restore unions its rows
([`tests_anchors.rs`](../../../packages/core/crates/tearleads-client/src/backup/tests_anchors.rs)).
Nothing in the client reads them to refuse a served folder.
