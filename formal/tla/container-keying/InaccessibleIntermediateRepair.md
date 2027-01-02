# Repair below an inaccessible stale intermediate

[`InaccessibleIntermediateRepair.tla`](./InaccessibleIntermediateRepair.tla)
models repair below an intermediate the writer cannot access. On a path
root → mid → leaf, a root rotation that does not re-key `mid` leaves it pinned
to the retired root epoch. A writer whose only grant is on
`leaf` cannot re-key `mid`, and must not be given its key. The model shows that
the writer's writes nevertheless never depend on another device.

| Model action or predicate | Production seam |
| --- | --- |
| `RotateRoot`, `AuthorizedRotateRoot` | [`assertGrantedPathsCurrentBelow`](../../../packages/api/src/workflows/containers/mutations/shared/grantedPathCurrency.ts) refuses stale granted paths; [`assertDescendantRekeysWritable`](../../../packages/api/src/workflows/containers/mutations/shared/descendantRekeyAccess.ts) checks a standalone revoker's retained authority; [`plan_carried_descendant_rekeys`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/carried_rekeys.rs) (and [`plan_carried_rekeys_local`](../../../packages/core/crates/tearleads-engine/src/sync/steps/repair/step_repair_carried.rs) in the step runtime) signs the rekeys |
| `WriteAccepts` | [`assert_linked_folder_keys_current`](../../../packages/core/crates/tearleads-engine/src/sync/folders/folder_key_currency.rs), checked before any new ciphertext by [`push_queued_document_updates_with_heal`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_stale_heal.rs) and [`enter_push_or_pull_pass`](../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_settle.rs) (and re-checked before building the request in [`encrypt_and_build_push_request`](../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_push.rs)), and [`assertContainerKekParentEdgesCurrent`](../../../packages/api/src/access/shared/internal/containerKekTargets.ts) in the API at commit |
| `WriterRepairLeaf` | [`build_container_rekey_plan`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/plan_rekey.rs) re-keys the writer's own container below a current parent, wrapping to the parent public key from [`for_wrapping`](../../../packages/core/crates/tearleads-engine/src/sync/folders/folder_key_currency.rs), which gives it out only while the parent's whole path is current |
| `OtherMemberRepairsMid` | [`repair_document_ancestors_standalone`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/ancestor_repair.rs) and [`RepairDocumentAncestorsStep`](../../../packages/core/crates/tearleads-engine/src/sync/steps/repair/step_repair.rs) on a device whose signer has write access at the stale level |
| `WriterWrites` | [`projection_with_current_ancestors`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/ancestor_repair.rs) and `repair_document_ancestors_standalone` advance only through a current path; otherwise [`SyncError.ContainerKekRepairInaccessible`](../../../packages/core/crates/tearleads-engine/src/sync/transport/error.rs) parks the pass |
| `WriterHoldsOnlyGrantedKeys` | [`require_container_path_user_access`](../../../packages/core/crates/tearleads-core/src/keying/container/grants/path.rs) authorizes a container rekey over the root-to-target path only, so a grant further down never reaches an ancestor |

`RotateRoot` is a revocation: the revoked member keeps every root epoch minted
so far. `RevokedReachesMid` and `RevokedReachesLeaf` close that set over parent
wraps and sealed keyrings, which is what makes a stale intermediate dangerous:
its key is still reachable even though the root moved on.

Fairness follows [`NoBrickedDevice`](./NoBrickedDevice.md): only the blocked
writer's own step, `WriterRepairLeaf`, is fair. `OtherMemberRepairsMid` may
happen but nothing may depend on it. `WriterEventuallyUnblocked` therefore holds
only because `RotateRoot` re-keys `mid` in the same step. The rotator must retain
write authority on `mid` after the rotation. `leaf` is never part of that
step: it is the writer's own to repair. Setting `RotationCarriesRepairs = FALSE`
is a rotation that commits alone, and the writer is parked for good on every
behavior where no other member writes beneath `mid` again. A best-effort repair
by the rotating device afterwards would not change that verdict.

`RotatorRetainsAccess = FALSE` models a self-revoke that removes its signer's
last write authority on `mid`. The self-revoke configuration disables that
committing action, abstracting the API's atomic refusal, and the leaf writer
stays able to write. For the SDK's initial revoke without carried repairs, the
API returns `container_descendant_rekeys_inaccessible` with the unwritable owed
levels. A custom client submitting self-signed carried repairs is rejected with
403 by cryptographic batch preflight, before mutation or the missing-repair
check. A post-revoke-path signature regression covers that authorization guard;
`container_descendant_rekeys_inaccessible` does not replace
signature-verification failures. The SDK reports the terminal API refusal
through the request error reporter and returns null. The separate
`AuthorizedRotateRoot` action models another authorized member completing the
revoke. Fairness on that member's own action establishes
`AuthorizedRevokeEventuallyCommits`; it adds no fairness assumption to the leaf
writer's no-brick property. The route test
[`selfRevokeDescendants.test.ts`](../../../packages/api/src/routes/containers/selfRevokeDescendants.test.ts)
covers refusal, atomic rollback, completion by the owner, a proactively carried
batch, and a self-revoker retaining a separate grant on `mid`. Without the
authority guard, an incapable rotator leaves `mid` stale; the negative control
checks `GrantedPathNeverStranded` detects that harm.

With rotations carrying their repairs, `mid` is never stale, so the other two
hazards are unreachable, and `GrantedPathNeverStranded` states that directly.
Their controls are therefore taken where a rotation commits alone, which is also
what a dishonest or misconfigured server committing a rotation without repairs
looks like:
`WholePathCurrency = FALSE` checks only the writer's own edge and reproduces a
write the revoked member can open, and `WriterGivenMidKey = TRUE`, the rejected
alternative of serving the writer the intermediate's key so it can repair
upward, violates `WriterHoldsOnlyGrantedKeys`, since that key also opens the
intermediate's other children.

The model abstracts signatures, ciphertext, and policy evaluation. It has one
granted container; production computes the carried closure over the whole
subtree — every proper ancestor of a directly granted container plus every
container holding a multi-linked document (`>= 2` linked containers) and its
proper ancestors strictly below the rotated container — and requires the entire
closure with no lazy-remainder waiver. Every reachable organization tree fits
inside [`MAX_STAGED_CARRIED_REKEYS`](../../../packages/validators/src/util/containerKekKeyringWire.ts)
(1,024; carried inline up to `MAX_ROTATION_CONTAINER_REKEYS` = 256, or promoted
atomically from 64-entry stages up to 1,024 as modeled in
[`StagedCarriedRekeys.md`](./StagedCarriedRekeys.md)):
[`assertOrganizationCarriedRekeyCap`](../../../packages/api/src/workflows/containers/mutations/shared/carriedRekeyCap.ts)
enforces that ceiling structurally under the organization lock on share
(including group policy grant additions and creates with direct grants),
subtree move under a non-root parent, and multi-container document link — never
on revoke, rekey, unlink, or purge — returning
`container_carried_rekey_limit_reached` (409) before a tree can grow past the
cap ([docs/limits-hard.md](../../../docs/limits-hard.md#container-keying)
documents the structural bound). The matching precondition on a
container's first direct grant, a current chain above it, is enforced by
[`assertParentKekStateCurrent`](../../../packages/api/src/workflows/containers/mutations/shared/parentKekState.ts)
and is not modeled: the grant exists from `Init`. Ordinary group
rematerialization retains organization-admin access: the policy mutation
boundary requires organization admin even for a group's own admin
([`lockOrganizationReadModelForPolicyMutation`](../../../packages/api/src/workflows/principals/principalPolicyMutationAuthorization.ts)).
Leaving an ordinary group does not remove that independent root grant. The
lost-authority configuration models standalone user-grant self-revocation; it
does not claim that leaving the reserved Admins group is supported. Supplied
carried rekeys still pass their own signed authorization checks before the final
currency check. The API tests
[`inaccessibleIntermediateRepair.test.ts`](../../../packages/api/src/routes/documents/inaccessibleIntermediateRepair.test.ts),
[`multiLinkedCarriedRekeys.test.ts`](../../../packages/api/src/routes/containers/rekey/multiLinkedCarriedRekeys.test.ts),
[`carriedRekeyCap.test.ts`](../../../packages/api/src/routes/containers/rekey/carriedRekeyCap.test.ts),
and
[`carriedRekeyCapPolicyAndLinks.test.ts`](../../../packages/api/src/routes/containers/rekey/carriedRekeyCapPolicyAndLinks.test.ts),
alongside the Rust engine tests
[`sync_container_carried_rekeys_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_container_carried_rekeys_tests.rs)
and
[`sync_container_repair_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_container_repair_tests.rs),
exercise both sides with real keys.
