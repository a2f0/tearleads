# No Bricked Device

[`NoBrickedDevice.tla`](./NoBrickedDevice.tla) models the invariant that no
device may ever be unable to read or write because another device holds a
cache or must issue a write first. Every client refusal rule is a parameter
checked against that invariant before it is implemented. Two currency rules
that look protective, requiring a newer [head](../../../docs/glossary/sync.md#head)
or every newer chain entry to cite the current authority, fail it, and the model
reports that failure in seconds.

One dependent object cites one authority. In the container instance the
authority is an ancestor container's manifest head and the dependent a
descendant's; in the principal-policy instance the authority is the Admins
policy head and the dependent a group policy. The honest API commits a
dependent head only for a signer with membership at the current authority
head, citing exactly that head. Devices hold independent
[checkpoints](../../../docs/glossary/sync.md#checkpoint) for both objects, sync
at arbitrary times, and verify each served projection with the refusal rules. One
distinguished member, the late signer, may be revoked at an authority head; a
dependent head that member signed before the revocation and delivered to a
device only after the authority advanced is the honest shape the currency rules
refused.

The abstraction maps to production at these seams:

| Model action or predicate | Production seam |
| --- | --- |
| `AdvanceAuthority` / `RevokeLateSigner` | a share, revoke, rekey, or move committed against the ancestor's current path by [`assertCurrentContainerPath`](../../../packages/api/src/workflows/containers/mutations/shared/manifests.ts); an Admins successor |
| `CommitDependent` | [`assertAccessEventDependenciesMatchRequest`](../../../packages/api/src/workflows/containers/mutations/shared/events.ts), which refuses a descendant event whose signed citations are not the current heads at commit |
| `HonestSync` / `DishonestSync` | [`accept_container_projection`](../../../packages/core/crates/tearleads-engine/src/sync/steps/policy/step_projection_checkpoints.rs), which applies every rule below to a container before a key of it is used; [`verify_container_writer_projection`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_verify.rs) verifying the served path through [`verify_container_manifest_path`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_verify.rs); [`verify_document_writer_projection`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_verify_doc.rs) verifying the served document head and history through [`verify_document_manifest_chain_with_core`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_verify_doc_chain.rs) and [`verify_document_link_set_bundle`](../../../packages/core/crates/tearleads-engine/src/sync/proj/projections_verify.rs); [`verifyPrincipalPolicyBundle`](../../../packages/crypto/src/keying/principalPolicy/principalPolicy.ts) for a group policy |
| `DropAuthorityReference` / `DeleteAuthority` | a group grant becomes history-only; [`deleteOrganizationGroupRows`](../../../packages/api/src/workflows/organizations/groups/groupDeletion.ts) removes encrypted group payloads and key envelopes while retaining signed public policy states |
| `AuthorityEvidenceServed` | [`loadProjectionPolicyEvidence`](../../../packages/api/src/workflows/principals/projection/projectionPolicyEvidence.ts) adds public policy and directory history after projection access is authorized; [`PolicyHistoryReadStep`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_step.rs) and [`verify_organization_directory_payload`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_org.rs) check signatures, directory commitments, and historical group scope |
| `SyncAuthority` | the ancestor's own projection fetched by `ApiClient.getContainerWriterProjection` |
| `DeviceWrite` | a content write citing the heads `verify_container_writer_projection` verified, which the API commits only against the current path through `assertCurrentContainerPath` |
| `RollbackOk` / `ForkOk` | [`enforce_container_projection_checkpoint`](../../../packages/core/crates/tearleads-engine/src/sync/steps/policy/step_projection_checkpoints.rs) and [`verifyAccessManifestLocalCheckpoint`](../../../packages/crypto/src/keying/access/checkpoints.ts) (rollback, equivocation, and a chain that does not extend the checkpoint); [`verifyPrincipalPolicyCheckpoint`](../../../packages/crypto/src/keying/principalPolicy/principalPolicyCheckpoint.ts) |
| `CitationOk` | [`assert_cited_ancestors_do_not_regress`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_citations.rs) (container projections) and [`assert_cited_ancestors_do_not_regress`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/cited_paths_floors.rs) (document citations); [`verifyPrincipalPolicyBundle`](../../../packages/crypto/src/keying/principalPolicy/principalPolicy.ts) and [`verifyPrincipalHistoryPage`](../../../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistoryPage.ts) |
| `ServedAuthorityOk` | [`assert_served_ancestors_descend_from_citations`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_citations.rs) on verified container paths; [`assert_container_heads_descend_from_floors`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/cited_paths_floors.rs) and [`descends_from`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/cited_paths_floors.rs) on document lineage floors |
| `SignerOk` | the signer authorized by [`verifyContainerAccessManifest`](../../../packages/crypto/src/keying/containerAccess/containerAccess.ts) against the path [`resolve_cited_ancestor_nodes`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_citations.rs) and [`reconstruct_cited_container_paths`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/cited_paths.rs) rebuild from the event's citations; [`verifyDocumentLinkSetManifest`](../../../packages/crypto/src/keying/documentAccess/documentAccess.ts) against the linked-container paths a document event cites; [`verifyPrincipalPolicyBundle`](../../../packages/crypto/src/keying/principalPolicy/principalPolicy.ts) and [`verifyPrincipalHistoryPage`](../../../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistoryPage.ts) |

Container authorization can also flow through a group: its signed policy
reference supplies the signer's membership at commit. The group projection
trace exercises this instance after the group removes the signer.

For this instance, a committed group successor and its directly granted
container heads advance atomically.
[`putPrincipalPolicyInTransaction`](../../../packages/api/src/workflows/principals/putPrincipalPolicy.ts)
holds the exclusive group-reference lock and runs
[`applyPrincipalContainerRematerializations`](../../../packages/api/src/workflows/principals/principalContainerRematerialization.ts)
in the same transaction.
[`listRequiredContainerRematerializations`](../../../packages/api/src/workflows/principals/principalContainerRematerialization.ts)
requires a grant refresh or rekey for every direct grant whose policy reference
changes;
[`rematerializationInputs`](../../../packages/api/src/workflows/principals/principalContainerRematerialization.ts)
rejects an omitted update. The HTTP regression
[`policyContainerRematerialization.test.ts`](../../../packages/api/src/routes/principals/policyContainerRematerialization.test.ts)
checks that an omitted dependent mutation returns 409 and rolls back the group
rotation, and that same-key-epoch successors also refresh references. Access
loss tombstones are an additional effect, not the whole membership transition.
Descendants without a direct group grant can retain their older signed ancestor
citations: these are the honestly committed heads the SDK must still accept.

`CurrentSignerOk` demands membership at the served current authority, which
rejects valid history after revocation. Its `RefuseSignerRevokedAtCurrent`
parameter stays `FALSE`; the API still checks current membership when
committing new work.

`StaleHeadOk` and `StaleChainOk` have no production seam by design. The first
requires a head newer than the device's checkpoint to cite the served current
authority head. The second requires every chain entry newer than the
checkpoint to cite it, a rule
[`ExternalAuthorityProgress`](../../../packages/core/crates/tearleads-core/src/keying/principal/policy/authority.rs)
does not apply. Both stay in the model as parameters, `FALSE` in every
registered configuration, so the negative controls below can show what each
would cost.

## Registered configurations

[`NoBrickedDevice.cfg`](./NoBrickedDevice.cfg) sets `ServerHonest = TRUE`
with the production rule set, two devices, and three versions of each object.
Only the honest server's delivery to each device and each device's own write
are fair; server-side writes are not, so the liveness properties must hold on
behaviors where no other device ever writes again. `DeviceEventuallyCurrent`
is the read half: every device eventually holds the current heads.
`DeviceEventuallyWrites` is the write half: `DeviceWrite` commits only at the
current heads, as the honest API requires, and every device whose grant stays
current eventually commits a write of its own. TLC also checks that
checkpoints and held citations are monotone, that a held chain never
contradicts a checkpoint the device already held, that the held authority
covers the held citation, that the held signer had membership at its
citation, and that the honest server is never refused. The run explores
792,769 generated and 140,028 distinct states.

[`NoBrickedDeviceAdversary.cfg`](./NoBrickedDeviceAdversary.cfg) sets
`ServerHonest = FALSE`: a served projection may carry any genuine authority
head and any dependent head the late signer could have forged, agreeing with
the honest chain through any prefix. The safety properties are per device, so
this configuration uses one device; liveness is not checked, since a
dishonest server can simply withhold. The run explores 687,018 generated and
21,927 distinct states.

## Negative controls

`bun run check:protocol-negative-controls` (part of `check:fast`) derives one
configuration per entry in
[`scripts/protocol/protocolNegativeControls.ts`](../../../scripts/protocol/protocolNegativeControls.ts),
flips a single rule, and requires TLC to report exactly the named violation:

- `ServeDeletedAuthority = FALSE` violates `HonestServerNeverRefused`:
  deleting the group must not remove public proofs needed by a fresh reader.
- `ServeHistoryOnlyAuthority = FALSE` violates `DeviceEventuallyCurrent`:
  current-grant authorization alone strands a device on retained citations.
- `RefuseSignerRevokedAtCurrent = TRUE` violates `HonestServerNeverRefused`:
  even a fresh device rejects history signed before the signer was removed.
- `RefuseStaleHeadCitation = TRUE` violates `DeviceEventuallyCurrent` and, as
  a safety latch, `HonestServerNeverRefused`: a device holding the dependent
  refuses the honest late-delivered head and can only advance after another
  device writes.
- `RefuseStaleChainCitation = TRUE` violates `DeviceEventuallyCurrent`: the
  refused entry stays in the chain, so even a later honest successor citing
  the current authority cannot heal the device.
- `WriteRequiresFreshDependent = TRUE` violates `DeviceEventuallyWrites`: a
  writer that waits for the dependent head to cite the current authority after
  the authority advances can only write once another device re-signs the
  dependent.
- Turning off `RefuseFork`, `RefuseRollback`, `RefuseCitationRegression`,
  `RefuseServedAuthorityRollback`, or `RefuseSignerRevokedAtCitation` under
  the adversary violates, respectively, `HeldChainNeverContradictsCheckpoint`,
  `CheckpointsAreMonotone`, `HeldCitationsNeverRegress`,
  `HeldAuthorityCoversHeldCitation`, and `HeldSignerWasMemberAtCitation`.

A new refusal rule is added as one more parameter and set `TRUE` in the
registered configurations only if the liveness run still passes.

## Implementation trace projection

`bun run check:no-brick-projection` (part of `check:fast`) replays recorded
implementation runs through this model, alongside Rust engine verifier tests in
[`tearleads-engine`](../../../packages/core/crates/tearleads-engine/) and live
API integration tests:

- [`noBrickContainerProjection.test.ts`](../../../packages/client-sdk/src/data/keyingProjectionVerification/noBrickContainerProjection.test.ts),
  [`noBrickGroupProjection.test.ts`](../../../packages/client-sdk/src/data/keyingProjectionVerification/noBrickGroupProjection.test.ts),
  and [`noBrickHistoricalPolicyProjection.test.ts`](../../../packages/client-sdk/src/data/keyingProjectionVerification/noBrickHistoricalPolicyProjection.test.ts)
  drive the Rust `tearleads-engine-wasm` projection verifier
  (`verify_container_writer_projection`, `GroupPolicyWarmupStep`, and
  `enforce_and_advance_projection_checkpoints`) through late delivery,
  late-chain, fresh-device, group-historical-signer, and deleted-group
  scenarios.
- [`noBrickPolicyProjection.test.ts`](../../../packages/client-sdk/src/data/keyingProjectionVerification/noBrickPolicyProjection.test.ts)
  drives `verifyPrincipalPolicyBundle` through the stale-chain shape: a group
  successor by a since-removed admin citing the older Admins head is accepted
  after Admins advances, a later successor by the replacement admin is accepted
  with that entry in its chain, and a citation regression, the removed admin
  citing the head that removed them, and a rollback below the checkpoint are
  refused.
- [`cited_paths_rollback_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/cited_paths_rollback_tests.rs)
  drives `assert_cited_ancestors_do_not_regress` and
  `assert_container_heads_descend_from_floors` over ancestor-citation
  non-regression and rollback refusals.
- [`sync_container_group_history_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_container_group_history_tests.rs)
  verifies historical group-policy authorization across group rotations, while
  [`admin_policy_history_tests.rs`](../../../packages/core/crates/tearleads-engine/src/admin/tests/admin_policy_history_tests.rs)
  checks paged public and projection policy history plus organization directory
  payload verification. The real API + SDK counterpart is
  [`packages/api/src/routes/principals/historicalPolicyProjection.test.ts`](../../../packages/api/src/routes/principals/historicalPolicyProjection.test.ts).

Each recorded verification becomes one `HonestSync` or `Verify` step whose
projection the recorder derives from the served bundles: the head's epoch, how
far its chain agrees with the honest chain, the root head its event cites, its
signer, and the served root's epoch. The generated module
([`scripts/protocol/noBrickTraceModule.ts`](../../../scripts/protocol/noBrickTraceModule.ts))
conjoins the model's own action, the model's `WellFormed` bound on what a server
can serve, and the recorded outcome per step, and pins the device's initial
checkpoint; a sequence, a served shape, or an outcome the model's rules disagree
with deadlocks TLC and fails the check. Six negative controls run every time — a
flipped final outcome in each late-delivery trace and a dropped revocation in
both container traces — so the oracle cannot silently go vacuous. Each trace
validates one recorded interleaving, not the state space; the registered bounded
runs remain the exploration.

## Boundary

Authority heads need an admin signature, so a dishonest server can roll one
back but not forge one; dependent heads can be forged by the late signer,
whose membership is the only one the model distinguishes. A forged dependent
head that extends the honest chain beyond a device's checkpoint, signed while
the late signer still had membership at the head it cites, is accepted: that
is the documented residual a revoked ancestor member keeps until the next
legitimate event on the descendant. A device that accepts such a head holds a
branch the model does not track, so it takes no further step. Detecting that
split view requires transparency witnessing, not a refusal rule; Gate 1–3
witnessing, `document_content_head` logging, fail-closed client proof
enforcement, and strict-witnessed offline `.tlproof` v1 verification are
implemented and verified in live-API parity (`live_api_cli.rs`), while live
staging/production manifest and external witness rollout remains tracked under
[#3771](https://github.com/a2f0/tearleads/issues/3771)
([transparency architecture ADR](../../../docs/keying-design/transparency-adr.md)).
Signatures,
hashes, the grant algebra, and the checkpoint persistence are outside the
abstraction. The model serves a policy projection as one atomic tuple, where
production makes separate reads (the organization, its Admins group, the
metadata root). A commit between two reads serves a chain extending the head
the other read cites; the client rereads once instead of reporting tampering.
This is exhaustive bounded model checking, not a proof.

Writer projections may omit manifest bundles a device cited from its own
durable verified-bundle table. The device rebuilds the same served
tuple from those exact bytes before any rule here runs, so the projections this
model serves are unchanged, and nothing a device reads depends on another
device's table. Losing the table only removes citations; the next read arrives
complete. The cite-held and omit-cited rules that make this hold for every
eviction are checked in [`ManifestHistory`](./ManifestHistory.md).

This model covers the keying refusal rules; see
[limits that trade write liveness](../../../docs/limits-hard.md#limits-that-trade-write-liveness)
for how the invariant holds across the protocol under an honest server
(including DEK-keyring content-key rotation in
[`DocumentKeyringReachability`](../document-sync/DocumentKeyringReachability.md)).
