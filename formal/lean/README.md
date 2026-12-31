# Lean proofs

A Lean 4 proof layer for the keying transparency log (Gate F3 of #2192) and
container access, checkpoint, and KEK lineage algebra (Gate F4 of #2682). Lean
never runs in production. The package states and proves properties of models of
the Rust core engines, re-checks compiled artifacts with `leanchecker-paranoid`,
and binds those models to production code through committed vector fixtures
that `cargo test` replays through Rust and `@tearleads/crypto` replays through
TypeScript. See the [formal verification overview](../README.md),
[TLA+ protocol models](../tla/README.md), and
[verification gates](../verification-gates.md) for how Lean, TLA+, and property
tests fit together.

## Layout

| Module | Production counterpart |
| --- | --- |
| [`Tearleads/Transparency/Tree.lean`](Tearleads/Transparency/Tree.lean) | [`merkle_root`](../../packages/core/crates/tearleads-core/src/transparency/tree.rs) and [`largest_power_of_two_less_than`](../../packages/core/crates/tearleads-core/src/transparency/tree.rs), and [`empty_tree_hash`](../../packages/core/crates/tearleads-core/src/transparency/frame.rs) and [`node_hash`](../../packages/core/crates/tearleads-core/src/transparency/frame.rs) |
| [`Tearleads/Transparency/Generate.lean`](Tearleads/Transparency/Generate.lean) | [`create_inclusion_proof`](../../packages/core/crates/tearleads-core/src/transparency/tree.rs) and [`create_consistency_proof`](../../packages/core/crates/tearleads-core/src/transparency/tree.rs) |
| [`Tearleads/Transparency/Verify.lean`](Tearleads/Transparency/Verify.lean) | [`verify_inclusion`](../../packages/core/crates/tearleads-core/src/transparency/verify.rs) and [`verify_consistency`](../../packages/core/crates/tearleads-core/src/transparency/verify.rs), check for check (including checkpoint `log_id` equality and proof-size vs checkpoint-size checks), with the same refusal codes |
| [`Tearleads/Transparency/Theorems.lean`](Tearleads/Transparency/Theorems.lean) | The F3 theorem statements |
| `*.lean` in [`formal/lean/Tearleads/Transparency/Proof/`](Tearleads/Transparency/Proof/) | Core F3 proofs and checkpoint-wrapper proofs ([`Proof/Checkpoints.lean`](Tearleads/Transparency/Proof/Checkpoints.lean)) |
| [`Tearleads/Transparency/Vectors.lean`](Tearleads/Transparency/Vectors.lean) | The cases in [`vectors/transparency.json`](vectors/transparency.json) |
| [`Tearleads/Access/PathAccess.lean`](Tearleads/Access/PathAccess.lean) | [`resolve_container_path_user_access_level`](../../packages/core/crates/tearleads-core/src/keying/container/grants/path.rs), [`reconcile_root_membership_and_effective_access`](../../packages/core/crates/tearleads-client/src/repos/container_access.rs), [`recompute_documents_effective_access_for_server_ids`](../../packages/core/crates/tearleads-client/src/repos/container_access_docs.rs), and [`resolveContainerStatePathUserAccessLevel`](../../packages/crypto/src/keying/containerAccess/containerPathAccess.ts) |
| [`Tearleads/Access/PathIntegrity.lean`](Tearleads/Access/PathIntegrity.lean) | [`assert_container_path_integrity`](../../packages/core/crates/tearleads-core/src/keying/container/grants/path.rs), [`require_container_path_user_access`](../../packages/core/crates/tearleads-core/src/keying/container/grants/path.rs), [`assertContainerPathIntegrity`](../../packages/crypto/src/keying/containerAccess/containerParentAuthority.ts), and [`requireContainerPathUserAccess`](../../packages/crypto/src/keying/containerAccess/containerPathAccess.ts) |
| [`Tearleads/Access/CheckpointLineage.lean`](Tearleads/Access/CheckpointLineage.lean) | [`check_access_manifest_local_checkpoint`](../../packages/core/crates/tearleads-core/src/keying/container/access/checkpoint.rs), [`verifyAccessManifestLocalCheckpoint`](../../packages/crypto/src/keying/access/checkpoints.ts), and [`lineage.rs`](../../packages/core/crates/tearleads-core/src/keying/container/kek/lineage.rs) |
| [`Tearleads/Access/LineageFloor.lean`](Tearleads/Access/LineageFloor.lean), [`LineageFloorWalkProofs.lean`](Tearleads/Access/LineageFloorWalkProofs.lean), and [`LineageFloorProofs.lean`](Tearleads/Access/LineageFloorProofs.lean) | `#2167` lineage floors and ancestor non-regression in [`cited_paths_floors.rs`](../../packages/core/crates/tearleads-engine/src/sync/crawl/cited_paths_floors.rs) and [`projection_citations.rs`](../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_citations.rs) |
| [`Tearleads/Access/Vectors.lean`](Tearleads/Access/Vectors.lean) and [`Tearleads/Access/VectorsPathLineage.lean`](Tearleads/Access/VectorsPathLineage.lean) | The cases in [`vectors/access.json`](vectors/access.json) |
| [`Tearleads/Canonical/Ordering.lean`](Tearleads/Canonical/Ordering.lean) | [`utf16_rank`](../../packages/core/crates/tearleads-core/src/canonical/ordering.rs) and [`compare_canonical_strings`](../../packages/core/crates/tearleads-core/src/canonical/ordering.rs) |
| [`Tearleads/Backup/Anchors.lean`](Tearleads/Backup/Anchors.lean) | `.tbu` restore merges in [`anchors.rs`](../../packages/core/crates/tearleads-client/src/backup/anchors.rs), [`anchors_org.rs`](../../packages/core/crates/tearleads-client/src/backup/anchors_org.rs), [`anchors_pins.rs`](../../packages/core/crates/tearleads-client/src/backup/anchors_pins.rs), and [`anchors_terminal.rs`](../../packages/core/crates/tearleads-client/src/backup/anchors_terminal.rs) |
| [`Tearleads/Backup/Vectors.lean`](Tearleads/Backup/Vectors.lean) | The cases in [`vectors/backup_anchors.json`](vectors/backup_anchors.json) |
| [`Tearleads/Sync/DocumentBirth.lean`](Tearleads/Sync/DocumentBirth.lean) | Document birth-manifest ownership matching (`classify_birth_manifest_match`) in [`adopt_decisions.rs`](../../packages/core/crates/tearleads-engine/src/sync/documents/adopt_decisions.rs) |
| [`Tearleads/Sync/DocumentLinkDelta.lean`](Tearleads/Sync/DocumentLinkDelta.lean) | Peer-link-preserving post-adoption placement deltas (`plan_adopted_document_link_delta`) in [`adopt_decisions.rs`](../../packages/core/crates/tearleads-engine/src/sync/documents/adopt_decisions.rs) |
| [`Tearleads/Sync/ContainerAdoption.lean`](Tearleads/Sync/ContainerAdoption.lean) | Container birth-manifest lineage trace, adoptability, and owed-move rules (`trace_create_manifest_bundle`, `verify_adoptable_container_identity`, `needs_owed_container_move`) in [`local_root_reconcile.rs`](../../packages/core/crates/tearleads-engine/src/sync/crawl/local_root_reconcile.rs) and [`adopt_decisions.rs`](../../packages/core/crates/tearleads-engine/src/sync/documents/adopt_decisions.rs) |
| [`Tearleads/Sync/SystemSlotFold.lean`](Tearleads/Sync/SystemSlotFold.lean) | Root/system reconciliation target checks, `#3954` kept-root fold selection, and `#3976` Contacts slot selection in [`local_root_reconcile.rs`](../../packages/core/crates/tearleads-engine/src/sync/crawl/local_root_reconcile.rs), [`adopt_decisions.rs`](../../packages/core/crates/tearleads-engine/src/sync/documents/adopt_decisions.rs), and [`container_metadata.rs`](../../packages/core/crates/tearleads-engine/src/seed/container_metadata.rs) |
| [`Tearleads/Sync/VectorsAdoption.lean`](Tearleads/Sync/VectorsAdoption.lean) and [`Tearleads/Sync/Vectors.lean`](Tearleads/Sync/Vectors.lean) | The cases in [`vectors/sync_adoption.json`](vectors/sync_adoption.json) |
| [`Tearleads/Sync/HttpSlotAdmission.lean`](Tearleads/Sync/HttpSlotAdmission.lean) | HTTP slot admission and the exclusive drain lease (`admit_http_slot`, `drain_after_request`) in [`http_slots.rs`](../../packages/core/crates/tearleads-client/src/sync/http_slots.rs) |
| [`Tearleads/Sync/WorkflowPolicy.lean`](Tearleads/Sync/WorkflowPolicy.lean) | How each kind of remote workflow uses the slots (`admit_workflow`) in [`workflow_policy.rs`](../../packages/core/crates/tearleads-client/src/sync/workflow_policy.rs) |
| [`Tearleads/Sync/VectorsHttpSlots.lean`](Tearleads/Sync/VectorsHttpSlots.lean) | The cases in [`vectors/sync_http_slots.json`](vectors/sync_http_slots.json) |

Every recursive definition takes explicit fuel and recurses structurally on it.
The public wrappers pass tree size, which bounds depth, and
[`Proof/Fuel.lean`](Tearleads/Transparency/Proof/Fuel.lean) proves fuel stops
mattering once it covers size.

## What is proved

[`Theorems.lean`](Tearleads/Transparency/Theorems.lean) states the four core F3
theorems for every tree size, the modules under
[`Proof/`](Tearleads/Transparency/Proof/) prove them, and
[`Proof/Checkpoints.lean`](Tearleads/Transparency/Proof/Checkpoints.lean)
states and proves nine checkpoint-wrapper theorems on top of them:

| Theorem | Statement | Proof |
| --- | --- | --- |
| `InclusionComplete` | For every tree size and leaf index, the honest audit path is accepted | `inclusion_complete` in [`Proof/Inclusion.lean`](Tearleads/Transparency/Proof/Inclusion.lean) |
| `InclusionSound` | Against an honest root, only the committed leaf is accepted at an index, whatever the audit path | `inclusion_sound` in [`Proof/Inclusion.lean`](Tearleads/Transparency/Proof/Inclusion.lean) |
| `ConsistencyComplete` | For every `previous <= size`, the honest consistency proof is accepted | `consistency_complete` in [`Proof/Consistency.lean`](Tearleads/Transparency/Proof/Consistency.lean) |
| `ConsistencySound` | Against an honest current root, an accepted proof pins the previous root to the root of the current tree's prefix | `consistency_sound` in [`Proof/ConsistencySound.lean`](Tearleads/Transparency/Proof/ConsistencySound.lean) |
| Checkpoint inclusion wrappers | Size mismatch refused (`object_mismatch`), `logId` independence, completeness, and soundness over `Checkpoint`/`InclusionProof` | `inclusionCheckpoint_{size_mismatch_refused,logId_independent,complete,sound}` in [`Proof/Checkpoints.lean`](Tearleads/Transparency/Proof/Checkpoints.lean) |
| Checkpoint consistency wrappers | `logId`, `previousTreeSize`, and `treeSize` mismatches refused (`object_mismatch`), completeness, and soundness (pinning `logId`, sizes, monotonicity, and prefix root) | `consistencyCheckpoints_{logId_mismatch_refused,previous_size_mismatch_refused,tree_size_mismatch_refused,complete,sound}` in [`Proof/Checkpoints.lean`](Tearleads/Transparency/Proof/Checkpoints.lean) |

`consistency_complete_five_six`, the 5 → 6 proof #2186 refused, is one
instance of `consistency_complete`.

`#guard_msgs` pins every theorem's axioms to at most Lean's standard `propext`,
`Classical.choice`, and `Quot.sound`, so a proof that silently picks up
`sorryAx` or a native-code axiom fails the build. Each of the four core
theorems was checked against a weakened model:

- Restoring the #2186 fold (dropping the `first = second` branch of
  `walkStep`) breaks `consistency_complete`.
- Accepting an inclusion proof without comparing roots breaks
  `inclusion_sound`.
- Skipping the previous-root comparison or the same-size equivocation check
  breaks `consistency_sound`.

The soundness theorems rely on the symbolic digest: `Digest.node` is
injective, so an accepted proof's nodes must be the honest ones. With a real
hash they read "or a collision exists".

### Access, checkpoint, and lineage algebra (Gate F4 of #2682)

[`Tearleads/Access/PathAccess.lean`](Tearleads/Access/PathAccess.lean),
[`PathIntegrity.lean`](Tearleads/Access/PathIntegrity.lean),
[`CheckpointLineage.lean`](Tearleads/Access/CheckpointLineage.lean),
[`LineageFloor.lean`](Tearleads/Access/LineageFloor.lean),
[`LineageFloorWalkProofs.lean`](Tearleads/Access/LineageFloorWalkProofs.lean),
and [`LineageFloorProofs.lean`](Tearleads/Access/LineageFloorProofs.lean)
prove the Gate F4 invariants over arbitrary path lengths, predecessor chains,
verified manifest graphs, and key-epoch histories:

| Theorem | Statement | Module |
| --- | --- | --- |
| `resolvePathAccess_append` | Effective path access is additive across root-to-leaf path concatenation via `maxLevel` | [`PathAccess.lean`](Tearleads/Access/PathAccess.lean) |
| `resolvePathAccess_snoc`, `resolvePathAccess_inherited_child` | One-step parent-to-child access recurrence (`max(parent, direct)`) and exact inheritance for children without direct grants, grounding local root-to-descendant propagation | [`PathAccess.lean`](Tearleads/Access/PathAccess.lean) |
| `resolveDocumentAccess_append`, `resolveDocumentAccess_monotone_grant` | Linked-document effective access is additive across server-accepted linked containers and monotone under grant additions | [`PathAccess.lean`](Tearleads/Access/PathAccess.lean) |
| `resolvePathAccess_monotone_grant` | Adding grants to any container along a path cannot lower effective access | [`PathAccess.lean`](Tearleads/Access/PathAccess.lean) |
| `ancestor_revoke_removes_access` | Revoking grants on an ancestor prefix removes access unless a descendant re-grants (`ancestor_revoke_no_access_iff`) | [`PathAccess.lean`](Tearleads/Access/PathAccess.lean) |
| `checkPathIntegrity_{sound,complete,nonRoot_refused,f1_ancestor_advancement}`, `walkPathIntegrity_org_before_contiguity`, `requirePathAccess_*` | Root origin, single-org isolation, acyclicity, parent-ID contiguity, exact refusal precedence (`missing_dependency` / `object_mismatch` / `unauthorized`), and unbounded F1 parent-hash advancement invariance | [`PathIntegrity.lean`](Tearleads/Access/PathIntegrity.lean) |
| `descends_refl`, `descends_trans`, `descends_antisymm` | Verified checkpoint descendancy (`DescendsFrom`) forms a partial order | [`CheckpointLineage.lean`](Tearleads/Access/CheckpointLineage.lean) |
| `verifyLocalCheckpoint_accepted_descends` | Every manifest accepted by `verifyLocalCheckpoint` descends from the local checkpoint | [`CheckpointLineage.lean`](Tearleads/Access/CheckpointLineage.lean) |
| `rollback_always_refused` | Any manifest below the local checkpoint epoch is refused with `rollback` | [`CheckpointLineage.lean`](Tearleads/Access/CheckpointLineage.lean) |
| `same_epoch_equivocation_refused` | A conflicting hash at the local checkpoint epoch is refused with `equivocation` | [`CheckpointLineage.lean`](Tearleads/Access/CheckpointLineage.lean) |
| `no_same_epoch_fork` | Distinct indices in an accepted checkpoint chain never share an epoch | [`CheckpointLineage.lean`](Tearleads/Access/CheckpointLineage.lean) |
| `lineage_non_latest_reuse_refused` | Returning to any previously seen KEK epoch other than the latest is refused with `key_epoch_reuse` | [`CheckpointLineage.lean`](Tearleads/Access/CheckpointLineage.lean) |
| `descendsFromMemo_{sound,complete}`, `descendsFromWalk_{older,cycle}_false`, `lineage_same_epoch_fork_impossible`, `lineage_floor_chain_transitivity`, `assertCitedAncestors_{prev_floor_descends,step_all_floors_descend}`, `served_ancestor_covers_historical_floor`, `unbounded_f1_honest_ancestor_advancement_accepted`, `assertContainerHeadsDescendFromFloors_sound`, `document_floor_*` | `#2167` lineage-floor graph walk soundness, completeness, cycle refusal, same-epoch fork impossibility, arbitrary-length chain transitivity, cited-ancestor/served-ancestor/document-floor soundness, and unbounded F1 honest ancestor advancement | [`LineageFloorWalkProofs.lean`](Tearleads/Access/LineageFloorWalkProofs.lean), [`LineageFloorProofs.lean`](Tearleads/Access/LineageFloorProofs.lean) |

Every Gate F4 theorem uses `#guard_msgs` on `#print axioms` and stays strictly
constructive (at most `[propext, Quot.sound]`, zero `Classical.choice` or
`sorryAx`).

### Canonical UTF-16 ordering and backup security-anchor merges

[`Tearleads/Canonical/Ordering.lean`](Tearleads/Canonical/Ordering.lean) proves
that `utf16_rank` in `tearleads-core` is strictly injective and order-isomorphic
to lexicographic UTF-16 code-unit order across all valid Unicode scalar values
(`utf16Rank_lt_iff_utf16CodeUnits_lexLt`, `utf16Rank_injective`).
[`Tearleads/Backup/Anchors.lean`](Tearleads/Backup/Anchors.lean) proves that
this device's own access-manifest checkpoint stays as it is, that only a later
one of a file (or one that this device lacks) is kept beside it, equivocation
refusal, immutable key / purge / founder binding, commutativity (except for
identity pins and checkpoints, where this device's own row decides),
idempotence, and that a file cannot raise provenance or override a verified
(`link`/`self`) local pin (which supersedes conflicting `observed` backup rows),
over the modeled columns of the `.tbu` v19 security-anchor restore merges in
`tearleads-client` (timestamp columns such as `updated_at` and `first_seen_at`,
as well as table-level cross-user signing-key uniqueness and cross-user
verified-over-observed supersession, are outside the single-row symbolic
model). Every theorem pins its axiom footprint with `#guard_msgs` on `#print
axioms` (using Lean's standard `[propext, Quot.sound]` plus `Classical.choice`
via `omega` on the arithmetic/order theorems; zero `sorryAx`), passes
`leanchecker-paranoid`, and exports
[`vectors/backup_anchors.json`](vectors/backup_anchors.json), which
[`lean_backup_vectors.rs`](../../packages/core/crates/tearleads-fuzz/src/lean_backup_vectors.rs)
replays directly through the production Rust crates under `cargo test`.

### Sync create adoption and system-slot fold

[`Tearleads/Sync/DocumentBirth.lean`](Tearleads/Sync/DocumentBirth.lean),
[`Tearleads/Sync/DocumentLinkDelta.lean`](Tearleads/Sync/DocumentLinkDelta.lean),
[`Tearleads/Sync/ContainerAdoption.lean`](Tearleads/Sync/ContainerAdoption.lean),
and [`Tearleads/Sync/SystemSlotFold.lean`](Tearleads/Sync/SystemSlotFold.lean)
prove 41 theorems over arbitrary manifest histories, link sets, and container
rows (covering the `#3959` create-retry and system-slot convergence rules):

| Theorem group | Statement | Module |
| --- | --- | --- |
| `classifyDocBirth_*` | Document birth-manifest classification refuses head/birth org mismatches, foreign signers (when `signerUserId` is present; an omitted `signerUserId` on an already cryptographically verified document projection is accepted, pinned in `sync_adoption.json`), and unrequested containers, stays invariant under arbitrary post-birth peer updates/moves/rekeys, prefers the current target over prior targets, and adopts own-device moves recorded in `priorTargets` | [`DocumentBirth.lean`](Tearleads/Sync/DocumentBirth.lean) |
| `planAdoptedLinkDelta_*` | Post-adoption placement deltas always include `desired`, preserve every peer-added link outside `birthLinked`, only unlink links in `birthLinked ∩ serverLinked \ {desired}`, emit `none` iff already converged, and replay to the exact local link set | [`DocumentLinkDelta.lean`](Tearleads/Sync/DocumentLinkDelta.lean) |
| `traceContainerBirth_*`, `verifyContainerAdoptable_*`, `needsOwedContainerMove_*` | Cyclic or truncated container lineage fails closed with `revalidation_refused`; foreign signer, org, slot, root, or pinned-slot parent mismatches fail with `foreign_container_create`; non-system folders tolerate arbitrary peer moves/rekeys; returning to birth never overrides a peer move while moving to a third folder emits an owed move | [`ContainerAdoption.lean`](Tearleads/Sync/ContainerAdoption.lean) |
| `verifyRootTarget_*`, `verifySystemTarget_*` | Root and system reconciliation reject non-root/slotted roots, foreign root or leaf creators, and mismatched slots while accepting honest 2-level paths | [`SystemSlotFold.lean`](Tearleads/Sync/SystemSlotFold.lean) |
| `foldable_*` | Pre-auth local copies (`orgId = none`, including copies directly under a kept account root `#3954`) and same-org copies directly under the account root fold; self-ids, synced rows, wrong/missing slots, other-org rows, and same-org subfolders never fold | [`SystemSlotFold.lean`](Tearleads/Sync/SystemSlotFold.lean) |
| `validateOnlineContactsKeyLen_*`, `selectContactsExisting_*` | Online Contacts seeding accepts only an exact 3168-byte ML-KEM-1024 epoch-1 key (never silently falling back to v1 on empty keys); existing-container lookup preserves v1-before-v2 priority | [`SystemSlotFold.lean`](Tearleads/Sync/SystemSlotFold.lean) |

Every theorem pins its axiom footprint with `#guard_msgs` on `#print axioms`,
passes `leanchecker-paranoid`, and exports
[`vectors/sync_adoption.json`](vectors/sync_adoption.json), which
[`lean_sync_vectors.rs`](../../packages/core/crates/tearleads-fuzz/src/lean_sync_vectors.rs)
replays directly through `tearleads-engine` under `cargo test`.

[`Tearleads/Sync/HttpSlotAdmission.lean`](Tearleads/Sync/HttpSlotAdmission.lean)
proves which sync HTTP operations may be in flight together, for any pool size,
lease length, list of active operations, organizations, session standing, and
clock reading:

| Theorem | Statement |
| --- | --- |
| `admit_preserves_slot_invariants`, `settle_preserves_slot_invariants` | Starting an admitted operation, or settling one, keeps the foreground pool within its size, at most one background pass (or one replay beside one crawl), exclusive work alone, and one read-model pass per organization |
| `foreground_concurrent_independent_of_background` | A foreground read that nothing exclusive, draining, or over the same organization blocks starts whatever background passes are active |
| `background_blocked_while_exclusive_draining` | No background pass starts while a drain lease holds |
| `exclusive_drain_deadline_bounded_and_expires` | A lease never holds work back for longer than one lease length, ends at its deadline, and then lets background work start |
| `refused_exclusive_renews_lease`, `exclusive_starts_once_drained` | Each refusal by work in flight renews the lease for one lease length, and the exclusive workflow starts once that work has drained |
| `renewal_holds_authenticated_work` | While the session waits for its renewal, no authenticated operation starts but the renewal itself and a sign-out |
| `logout_overrides_renewal_and_slots` | A sign-out always starts, and leaves nothing else in flight and no lease held |

[`Tearleads/Sync/WorkflowPolicy.lean`](Tearleads/Sync/WorkflowPolicy.lean)
builds on those rules for the policy that every remote workflow declares:

| Theorem | Claim |
| --- | --- |
| `local_only_ignores_slots`, `preempt_all_ignores_slots` | A workflow that sends nothing, and a sign-out, go on whatever is in flight |
| `local_answer_needs_no_slot`, `read_request_follows_slot_rules` | A read waits only once it has a request, and then by the slot rules |
| `exclusive_workflow_runs_alone` | A workflow that replays its requests goes on, even for its first step, only while nothing else is in flight |
| `signed_out_workflow_never_waits_for_session` | Work that sends no session never waits for one to be renewed |
| `non_foreground_count_positive_iff`, `background_implies_non_foreground_count_positive`, `foreground_only_zero_non_foreground_count` | `active_http_request_ids.len() - active_foreground_workflow_ids.len()` is positive iff a non-foreground operation is active; every background pass is counted in that surplus, while foreground-only work (such as `syncDataUsage`) contributes zero |

That waiting work does get its turn is a liveness claim, which
[`SyncHttpSlotConcurrency.tla`](../tla/document-sync/SyncHttpSlotConcurrency.md)
checks on a bounded instance.

## How the proofs go

The inclusion generator and verifier recurse on the same splits, so both
inclusion theorems are inductions on that shared recursion. The consistency
verifier is the RFC 9162 walk, which climbs the tree by halving indices while
the generator splits from the top. The consistency proofs never reason about
powers of two directly; they climb one level at a time:

- [`Proof/Split.lean`](Tearleads/Transparency/Proof/Split.lean): for 3 or more
  leaves the split point is twice the split point of half the size, rounded up.
- [`Proof/Pairing.lean`](Tearleads/Transparency/Proof/Pairing.lean): from that,
  a tree is the tree over its pair hashes, an odd last leaf carried up.
  Inclusion paths and subproofs split the same way, and for an odd previous size
  the subproof is the previous tree's last leaf followed by that leaf's
  inclusion path.
- [`Proof/Walk.lean`](Tearleads/Transparency/Proof/Walk.lean): the walk over
  such an inclusion path reaches both roots, by strong induction on the current
  tree's size.
- [`Proof/Consistency.lean`](Tearleads/Transparency/Proof/Consistency.lean): an
  even previous size verifies as its half does one level up, which reduces every
  case to the odd one.
- [`Proof/ConsistencySound.lean`](Tearleads/Transparency/Proof/ConsistencySound.lean):
  the same induction over arbitrary nodes. The previous tree's last leaf is
  unknown until the walk pins it down, so it is carried as a pointwise update of
  the leaf function.

`omega` handles all the arithmetic, because it only ever halves. Proofs stay
within Lean core; the package has no Lake dependencies, so its build needs no
network access.

## Vectors

`lake exe transparency-vectors` prints
[`vectors/transparency.json`](vectors/transparency.json). Each digest in it is
named by the leaf range `[lo, size]` it is the root of, and each case records
the outcome the model reaches: `ok` or a
[`KeyingVerificationCode`](../../packages/crypto/src/keying/core/verificationError.ts).

- Honest inclusion and consistency proofs cover every size pair through 32 leaves.
- Mutations cover every pair through 16 leaves: appended, dropped, replaced,
  and swapped nodes, shifted roots, rollback, foreign and neighboring leaves,
  neighboring and out-of-range indexes.
- Cases labeled `empty-prefix-any-root` are accepted by design, because the
  empty tree is a prefix of every tree.
- `checkpointConsistency` (15 cases) and `checkpointInclusion` (9 cases) cover
  checkpoint `logId` equality and precedence, `previousTreeSize`/`treeSize`
  agreement and precedence, rollback, equivocation, `logId` independence in
  inclusion, and empty-checkpoint/empty-proof `invalid_shape`. Shared
  `checkpointInclusion` vectors keep `proofTreeSize >= 1` plus `(0, 0)` to match
  TypeScript's wire normalization (see [Limits](#limits)).

Two suites replay the fixture. Each hashes the same ranges with the production
domain hashes, requires the production generators to produce every honest proof,
and requires the production verifiers to reach every recorded outcome, refusal
code included:

- [`lean_vectors.rs`](../../packages/core/crates/tearleads-core/src/transparency/lean_vectors.rs)
  calls the Rust engine directly. It runs in `cargo test`
  (`bun run --cwd packages/core test:rust`).
- [`transparencyLeanVectors.test.ts`](../../packages/crypto/src/keying/transparency/transparencyLeanVectors.test.ts)
  calls the `@tearleads/crypto` exports, which reach the same engine through
  the core's `TransparencyService`, so it also covers the reading of untyped
  input and the hexadecimal and integer conversions on the way. It runs in
  `test:protocol-conformance` and the crypto package tests.

Restoring the #2186 fold (dropping the `first == second` branch of
`consistency_roots` in
[`verify.rs`](../../packages/core/crates/tearleads-core/src/transparency/verify.rs))
makes both fail at the `honest 5 → 6` case.

`lake exe access-vectors` prints
[`vectors/access.json`](vectors/access.json), covering path-access resolution
(`null`, `read`, `write`, `admin`), path topology and required-access guards
(`ok`, `missing_dependency`, `object_mismatch`, `unauthorized`), local
checkpoint verification (`ok`, `object_mismatch`, `rollback`, `equivocation`,
`stale_predecessor`), KEK lineage epoch-reuse (`ok`, `key_epoch_reuse`), and
`#2167` lineage floors (`citedAncestorRegression`, `servedAncestorDescent`,
`documentFloors`):

- [`lean_vectors.rs`](../../packages/core/crates/tearleads-core/src/keying/container/lean_vectors.rs)
  replays `pathAccess`, `pathIntegrity`, `checkpoint`, and `lineage` through
  the Rust core (`resolve_container_path_user_access_level`,
  `assert_container_path_integrity`, `require_container_path_user_access`,
  `check_access_manifest_local_checkpoint`, and `kek/lineage.rs`).
- [`accessLeanVectors.test.ts`](../../packages/crypto/src/keying/containerAccess/accessLeanVectors.test.ts)
  replays `pathAccess`, `pathIntegrity`, `checkpoint`, and `lineage` through
  `@tearleads/crypto` (`resolveContainerStatePathUserAccessLevel`,
  `assertContainerPathIntegrity`, `requireContainerPathUserAccess`,
  `verifyAccessManifestLocalCheckpoint`, and `verifyContainerKekState` with
  `allowHistoricalParentEpoch: true`). It runs in `test:protocol-conformance`
  and the crypto package tests.
- [`lean_lineage_vectors.rs`](../../packages/core/crates/tearleads-engine/src/sync/mutations/lean_lineage_vectors.rs)
  replays `citedAncestorRegression` (10 cases), `servedAncestorDescent` (6 cases),
  and `documentFloors` (5 cases) directly through `tearleads-engine`'s
  `projection_citations.rs` and `cited_paths_floors.rs` under `cargo test`
  (Rust only).

`lake exe backup-anchor-vectors` prints
[`vectors/backup_anchors.json`](vectors/backup_anchors.json), containing 35
cases across five sections: 5 `accessCheckpoints`, 16 `identityPins`, 4
`purgeCheckpoints`, 4 `founders`, and 6 `canonicalOrdering`:

- [`lean_backup_vectors.rs`](../../packages/core/crates/tearleads-fuzz/src/lean_backup_vectors.rs)
  replays all 35 cases directly against `tearleads-client`'s monotonic `.tbu`
  v19 restore merges and `tearleads-core`'s `compare_canonical_strings` under
  `cargo test` (`bun run --cwd packages/core test:fuzz` / `test:rust`). This
  fixture is replayed in Rust only and is not part of TypeScript's
  `test:protocol-conformance`.

`lake exe sync-adoption-vectors` prints
[`vectors/sync_adoption.json`](vectors/sync_adoption.json), containing 61 cases
across eight sections: 11 `docBirthMatch`, 6 `docAdoptedLinkDelta`, 14
`containerAdoption`, 4 `containerOwedMove`, 9 `reconciliationTargets`, 11
`systemSlotFoldable`, 3 `onlineContactsKey`, and 3 `contactsSlotSelection`:

- [`lean_sync_vectors.rs`](../../packages/core/crates/tearleads-fuzz/src/lean_sync_vectors.rs)
  replays all 61 cases directly against `tearleads-engine`'s pure adoption,
  link-delta, reconciliation-target, system-slot fold, and Contacts slot
  functions under `cargo test` (`bun run --cwd packages/core test:fuzz` /
  `test:rust`). This fixture is replayed in Rust only and is not part of
  TypeScript's `test:protocol-conformance`.

`lake exe sync-http-slot-vectors` prints
[`vectors/sync_http_slots.json`](vectors/sync_http_slots.json), whose 988 cases
try 12 operations, and 7 workflow policies with and without a request, against
38 combinations of active operations, session standing, and drain lease:

- [`lean_http_slot_vectors.rs`](../../packages/core/crates/tearleads-fuzz/src/lean_http_slot_vectors.rs)
  replays every case directly against `tearleads-client`'s `sync::http_slots`
  and `sync::workflow_policy` under `cargo test`, and checks that the fixture
  uses the production pool size and lease length. This fixture is also replayed
  in Rust only.

## Running

The toolchain is pinned in [`.mise.toml`](../../.mise.toml) and
[`lean-toolchain`](lean-toolchain), with checksums in
[`mise.lock`](../../mise.lock). It installs about 2.8 GB, so it is not part of
`check:fast`:

```sh
mise install github:leanprover/lean4
bun run check:protocol-proofs
bun run generate:protocol-proof-vectors
```

`check:protocol-proofs` requires the mise pin,
[`lean-toolchain`](lean-toolchain), and `lake --version` to agree, builds the
package with `lake build --wfail`, re-checks the compiled `Tearleads` module
independently with `lake env leanchecker-paranoid Tearleads`, and fails if any
regenerated fixture differs from the committed one.
`generate:protocol-proof-vectors` rewrites the fixtures instead.
`LEAN_TOOLCHAIN_ROOT` points both at a toolchain outside mise. Editors using
`elan` pick up [`lean-toolchain`](lean-toolchain) directly.

Both commands refuse `sorry`, `admit`, `native_decide`, `axiom`,
`implemented_by`, `extern`, and `unsafe` anywhere in the sources, comments
included. `--wfail` catches `sorry`, but the others build without a warning.

CI runs `check:protocol-proofs` in the `Lean proofs` job whenever this
directory, its tooling, or the pinned toolchain changes. The TypeScript replays
run on every change, and the Rust replays in the `Rust and WASM core` workflow
whenever the core or a vector fixture changes.

## Charon and Aeneas Rust-to-Lean extraction evaluation

Wave 4 of #3682 (advancing #2682) evaluated replacing the hand-written Lean
models + vector replays with direct Rust → Lean extraction via Charon and
Aeneas over
[`packages/core/crates/tearleads-core/src/transparency/`](../../packages/core/crates/tearleads-core/src/transparency/)
and
[`packages/core/crates/tearleads-core/src/keying/`](../../packages/core/crates/tearleads-core/src/keying/):

- **Toolchain and build-isolation conflict**: Charon requires a specific pinned
  nightly `rustc` toolchain (this workspace pins stable Rust in
  [`.mise.toml`](../../.mise.toml)), and generated Aeneas Lean code depends on
  the external `AeneasVerif/aeneas` Lake library over git/network. This package
  intentionally keeps zero Lake dependencies so `check:protocol-proofs` builds
  offline in CI without network fetches.
- **Rust subset coverage**: `transparency/{tree,verify}.rs` uses
  `split_at_checked`, `is_multiple_of`, `u64::try_from`, `&mut &[Digest]`, and
  `sha2::Sha256`; `keying/` uses `JsValue<'t>`, `BTreeSet`, `BTreeMap`, and
  `f64` for JS-number parity. Extracting them cleanly would require carving out
  a separate `no_std`/pure-Rust verification sub-crate constrained to Charon's
  supported subset, duplicating or wrapping types that today execute directly
  over protobuf/JS evidence.
- **Decision**: Retain the zero-dependency Lean 4 model + `leanchecker-paranoid`
  kernel re-check + Rust/TypeScript vector replay architecture for unbounded
  algebraic theorems, and complement it with 34 Kani proof harnesses
  (`#[cfg(kani)] #[kani::proof]`) across
  [`kani_proofs.rs`](../../packages/core/crates/tearleads-fuzz/src/kani_proofs.rs),
  [`kani_proofs_backup_tables.rs`](../../packages/core/crates/tearleads-fuzz/src/kani_proofs_backup_tables.rs),
  [`kani_proofs_checkpoints.rs`](../../packages/core/crates/tearleads-fuzz/src/kani_proofs_checkpoints.rs),
  [`kani_proofs_checkpoint_decisions.rs`](../../packages/core/crates/tearleads-fuzz/src/kani_proofs_checkpoint_decisions.rs),
  [`kani_proofs_http_slots.rs`](../../packages/core/crates/tearleads-fuzz/src/kani_proofs_http_slots.rs),
  [`kani_proofs_identity_pins.rs`](../../packages/core/crates/tearleads-fuzz/src/kani_proofs_identity_pins.rs),
  [`kani_proofs_placements.rs`](../../packages/core/crates/tearleads-fuzz/src/kani_proofs_placements.rs),
  [`kani_proofs_sync.rs`](../../packages/core/crates/tearleads-fuzz/src/kani_proofs_sync.rs),
  [`kani_proofs_sync_lanes.rs`](../../packages/core/crates/tearleads-fuzz/src/kani_proofs_sync_lanes.rs),
  and
  [`kani_proofs_transparency.rs`](../../packages/core/crates/tearleads-fuzz/src/kani_proofs_transparency.rs)
  over production Rust functions (`largest_power_of_two_less_than`,
  `verify_inclusion`/`verify_consistency` guards, `digest_from_hex`,
  `compare_canonical_strings`, `.tbu` header/IV codecs and backup table
  classification in
  [`device_tables.rs`](../../packages/core/crates/tearleads-client/src/backup/device_tables.rs),
  `unix_days_to_ymd`, `check_normalized_access_manifest_local_checkpoint`, the
  pure checkpoint and identity-pin transition helpers in
  [`checkpoint_decisions.rs`](../../packages/core/crates/tearleads-client/src/repos/checkpoint_decisions.rs)
  and
  [`identity_pin_decisions.rs`](../../packages/core/crates/tearleads-client/src/repos/identities/identity_pin_decisions.rs),
  and the sync, held-placement, and purge-placement state machines in
  `tearleads-client::sync`). The `tearleads-fuzz`
  library target depends only on the pure Sans-I/O crates (`tearleads-core`,
  `tearleads-client`, and `tearleads-viewmodels`), so
  [`runKani.sh`](../../packages/core/scripts/runKani.sh) (`bun run --cwd
  packages/core check:kani`) verifies all 34 bounded harnesses directly under
  CBMC (with full assertion-reachability checks enabled; for CBMC tractability,
  `unix_days_to_ymd` checks both `i64` clamping tails plus a 10,900+ year civil
  span while Bolero samples arbitrary `i64`) in CI via
  [`.github/workflows/kani-and-fuzz.yml`](../../.github/workflows/kani-and-fuzz.yml),
  while `cargo test` also compiles and samples the shared proof predicates via
  Bolero. Revisit Charon/Aeneas only if upstream supports stable `rustc` and an
  offline Aeneas standard library.

## Limits

- The digest is symbolic. The model assumes a collision-free hash with leaf,
  node, and empty-tree inputs kept apart. For canonical-JSON trees
  (`principal_history_index_nodes`), leaves hash under
  `"tearleads.keying.transparency-leaf"` / `"tearleads.keying.principal-history-leaf"`,
  disjoint from `"tearleads.keying.transparency-node"` and
  `"tearleads.keying.transparency-empty-tree"` (tested in
  [`transparencyProofs.test.ts`](../../packages/crypto/src/keying/transparency/transparencyProofs.test.ts)).
  For the C2SP-compatible transparency log in Rust,
  [`TransparencyLeaf::leaf_hash`](../../packages/core/crates/tearleads-core/src/transparency/leaf.rs)
  frames leaves under `"tearleads.keying.transparency-leaf"` and hashes them
  with RFC 6962's `0x00` prefix (`SHA-256(0x00 || frame)`), disjoint from
  `0x01` interior nodes and `SHA-256("")` empty trees (replayed over all 3,735
  vectors in
  [`lean_vectors.rs`](../../packages/core/crates/tearleads-core/src/transparency/lean_vectors.rs)).
- Checkpoint `log_id` equality and proof-size versus checkpoint-size checks are
  modeled in [`Verify.lean`](Tearleads/Transparency/Verify.lean)
  (`verifyInclusionCheckpoint`, `verifyConsistencyCheckpoints`), proved in
  [`Proof/Checkpoints.lean`](Tearleads/Transparency/Proof/Checkpoints.lean),
  and replayed through `checkpointConsistency` and `checkpointInclusion` in
  [`vectors/transparency.json`](vectors/transparency.json). Wire input
  normalization (exact keys, integer/hash shapes, lone-surrogate UTF-8 log-id
  rejection, and TypeScript's `readPositiveInteger` rejecting
  `proof.treeSize = 0` with `invalid_shape` in
  [`transparencyProofs.ts`](../../packages/crypto/src/keying/transparency/transparencyProofs.ts)
  before calling Rust — whereas Rust/Lean report `object_mismatch` when
  `checkpoint.treeSize > 0` and `proof.treeSize = 0`, pinned in
  [`refusal_tests.rs`](../../packages/core/crates/tearleads-core/src/transparency/refusal_tests.rs)
  and
  [`transparencyBoundary.test.ts`](../../packages/crypto/src/keying/transparency/transparencyBoundary.test.ts);
  shared `checkpointInclusion` vectors cover `proofTreeSize >= 1` plus `(0, 0)`
  where all three layers agree on `invalid_shape`) remains outside the Lean
  model. In
  `CheckpointLineage.lean`, absent/falsy `local_checkpoint` (which Rust accepts
  as `Ok(None)`) and non-numeric `current.epoch == None` are likewise outside
  the symbolic model.
- The theorems hold for the models at every size, not directly for compiled
  Rust native/WASM code. The committed vector fixtures bind the Lean models to
  production code on bounded inputs: sizes through 32 leaves plus mutations
  through 16 leaves and 24 checkpoint-wrapper cases (`checkpointConsistency`
  and `checkpointInclusion`) for transparency (Rust and TypeScript), 11
  path-access, 15 path-integrity, 11 checkpoint, and 7 KEK lineage cases (Rust
  and TypeScript) plus 21 `#2167` lineage-floor cases (Rust `tearleads-engine`)
  for Gate F4 access algebra (vector chains stay well below production's
  `MAX_HISTORY_CHAIN_STEPS` cutoff), 35 canonical-ordering and `.tbu` v19 backup
  security-anchor cases (Rust only), 61 sync create-adoption,
  reconciliation-target, and system-slot fold cases (Rust only), and 988 HTTP
  slot and workflow admission cases (Rust only). A production divergence that
  shows only outside those bounds is not caught by the replay.
