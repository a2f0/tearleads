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
| `DeletedGrantsDoNotBlockProgress` | `applyPrincipalContainerRematerializations`, [`requireOrganizationGroupWithoutDeleteBlockers`](../../../packages/api/src/workflows/organizations/groupDeletion.ts), [`assertOrganizationUsersHaveNoCurrentDirectContainerGrants`](../../../packages/api/src/workflows/organizations/roster.ts) ignore retired grants |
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

## Client retirement evidence

A coded container-not-found response is only a planning hint. The SDK keeps the
signed grant and records skipped container IDs atomically with the exact
verified policy acknowledgement. Failed or unacknowledged commits do not retire
anything. Current projection and local acknowledgement
[checkpoint](../../../docs/glossary/sync.md#checkpoint) transactions reject a head
for one of those IDs, even the previously pinned head, as equivocation;
historical evidence remains usable. Backup restore unions these expectations and
keeps the live observation when another group retired the same container.
[`record_principal_grant_retirement`](../../../packages/core/crates/tearleads-client/src/repos/org_anchors.rs)
persists those pins in `principal_grant_retirements`,
[`tests_anchors.rs`](../../../packages/core/crates/tearleads-client/src/backup/tests_anchors.rs)
and
[`admin_grants_billing_tests.rs`](../../../packages/core/crates/tearleads-engine/src/admin_grants_billing_tests.rs)
cover durable retirement persistence and backup union, and
[`deletedContainerGrants.test.ts`](../../../packages/api/src/routes/principals/deletedContainerGrants.test.ts)
covers rotating past a deleted container on the API. This durable client
expectation is outside this model's honest-API progress abstraction.

An in-flight projection fetched before retirement can also be refused if it
finishes verification afterward. This is a consistency refusal: the returned
current-head view conflicts with the newly acknowledged retirement expectation,
not proof by itself of when the server produced that view.
