# Container depth remains readable

[`ContainerDepth.tla`](./ContainerDepth.tla) checks that a create or subtree
move preserves the path bound used by readers. Depth counts
edges from the root; the production limit counts containers, so a 100-container
path has depths zero through 99.

| Model action or predicate | Production seam |
| --- | --- |
| `Create` / `GuardCreateDepth` | [`persistCreatedContainerStructure`](../../../packages/api/src/workflows/containers/mutations/shared/containerStructure.ts) checks [`assertContainerDepth`](../../../packages/api/src/workflows/containers/mutations/shared/containerDepth.ts) before insertion, against the parent row the transaction read under the organization lock |
| `Move` / `GuardMoveDepth` | [`persistContainerStructure`](../../../packages/api/src/workflows/containers/mutations/shared/containerStructure.ts) checks the destination in [`assertContainerMoveDepth`](../../../packages/api/src/workflows/containers/mutations/shared/containerDepth.ts) |
| `Subtree` / `GuardSubtreeDepth` | `assertContainerMoveDepth` walks descendants and checks the deepest resulting depth |
| `HonestReadsAvailable` | [`MAX_CONTAINER_PATH_LENGTH`](../../../packages/validators/src/util/containerLimits.ts) (mirrored in [container_hierarchy.rs](../../../packages/core/crates/tearleads-client/src/repos/container_hierarchy.rs)) bounds [`loadContainerAccessPath`](../../../packages/api/src/workflows/containers/writerProjection/accessPaths.ts), [`validate_child_create_parent`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/plan_create.rs), [`validate_move_invariants`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/plan_move_recite.rs), and [`validate_container_reparent`](../../../packages/core/crates/tearleads-client/src/repos/container_hierarchy.rs) |
| `CommitMax` / `ApiReadMax` / `ClientReadMax` | the one shared `MAX_CONTAINER_PATH_LENGTH`: `assertContainerDepth` for commits, [`loadContainerPath`](../../../packages/api/src/workflows/containers/writerProjection/accessPaths.ts) for API path reads, and [`verify_container_writer_projection_with_memo`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_verify.rs) / [`ancestor_chain_len`](../../../packages/core/crates/tearleads-client/src/repos/container_hierarchy.rs) for client reads |
| `GuardMoveCycle` / `PathsReachRoot` | [`verifyContainerAccessManifest`](../../../packages/crypto/src/keying/containerAccess/containerAccess.ts), answered by the Rust core's [move rule](../../../packages/core/crates/tearleads-core/src/keying/container/grants/change.rs), refuses a destination parent path containing the moved container |

The bounded configuration explores five nodes and paths of up to three
containers, including moves where the moved root fits but a descendant does
not. Removing each of the create, move-root, and moved-descendant guards
independently violates `HonestReadsAvailable`; all three controls are registered.
`DepthMatchesParents` checks that moves update every descendant's depth.

Writers and readers bound paths separately in the model. Production shares
one constant, so the registered configuration sets the commit bound and both
reader bounds equal; a reader bound below the commit bound, the shape of an
earlier finding, is a registered control that violates `HonestReadsAvailable`
for the client reader. Ancestor walks are bounded by the node count, so the
model can also drop the move cycle guard: `GuardMoveCycle = FALSE` moves a
container under its own descendant and violates `PathsReachRoot`.

Structural mutations are atomic, corresponding to the API's organization-locked
transaction. This model does not establish SQL lock behavior, cryptographic
verification, authorization, or arbitrary-size correctness. Real API tests
create a correctly signed 100-container chain and exercise create, leaf move,
subtree move, and the exact valid boundary on SQLite and PGlite. SDK tests check
early destination refusal; the API must check descendants that a client may not
be able to discover.

This model covers structural create and move transitions only. Production
revocations do not change structure and do not call the depth guards;
revocation availability and carried-rekey obligations are outside this model.
It establishes no temporal liveness result.
