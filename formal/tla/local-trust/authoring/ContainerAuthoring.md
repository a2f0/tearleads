# Authorization before signing a container operation

[`ContainerAuthoring.tla`](./ContainerAuthoring.tla) separates fetching a valid
read projection from permission to author a mutation. The signed source and
destination grants determine permission; a successful projection response does
not. The server may echo any plan the client signs without checking authority.

| Model action or predicate | Production seam |
| --- | --- |
| `FetchVerifiedProjection` | [`unwrap_container_kek_path_for_mutation`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/wraps.rs) verifies the signed path before exposing keys to the materialized planners |
| `CanAuthor` / `SignMutation` / `CheckAuthorAccess` | [`assert_author_access_on_projection`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/wraps_access.rs) and [`resolve_author_access_on_projection`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/wraps_access.rs) check current membership in the verified path before creating a signed event |
| `EchoAcknowledgement` / `AcknowledgementsHaveAuthority` | [`parse_and_verify_container_mutation_ack`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/ack_verify.rs) and [`create_document_on_server`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/document_write_http.rs) trust matching local plans only after authoring checked permission |
| `ForgedAcknowledgement` / `CheckAcknowledgedHead` | `parse_and_verify_container_mutation_ack` refuses a response whose `manifestHash`, `eventHash`, or epoch differs from the signed plan, and [`assert_acknowledged_keyring_hash`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/ack_verify.rs) and [`compute_container_key_epoch_hash`](../../../../packages/core/crates/tearleads-engine/src/sync/keys/crypto_kek_wrap.rs) refuse mismatched KEK commitments, before any checkpoint advances |
| `AcknowledgedCheckpointIsSigned` | [`persist_acknowledged_container_mutations_atomically`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/ack_persist.rs) builds the `AccessManifestCheckpoint` only from the signed [`ContainerMutationPlanHead`](../../../../packages/core/crates/tearleads-engine/src/sync/mutations/wire_types.rs) after `parse_and_verify_container_mutation_ack` matched the response's head to it |
| `RefuseMutation` / `DocumentRefusalsAreVisible` | [`resolve_verified_container_write_access_level`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_authz.rs) and [`adopt_conflicted_document_manifest`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_adopt.rs) record local permission denials as `write_access_denied` (`DocumentSyncFailure.Failed`) for pending document creation |

The bounded choices cover read, write, and admin grants; child, system, and
document creation and link/unlink; sharing, revocation, rekeying, and moves.
Moves independently require admin on the source and write on the destination.
Document links require write on the target and on an existing linked source.
Group membership is abstracted into its verified effective access. Later policy
changes and the server's knowledge of current policy remain outside this local
authoring model. The effective grant belongs to the signed target organization.
For child and document creation, the signer's active personal organization does
not replace that target scope; cross-organization readers still cannot author
writes.

Acknowledgements are checked by hash, not echoed (#2716): the server returns
only the [head](../../../../docs/glossary/sync.md#head) it committed (manifest
hash, event hash, epochs, and KEK commitments), and the client compares each
with its signed plan before it pins anything. The pinned
[checkpoint](../../../../docs/glossary/sync.md#checkpoint) always comes from the
plan (`checkpoint`); the model tracks the head the accepted response names
separately (`ackHead`). `ForgedAcknowledgement` lets the dishonest server name a
head the client never signed; the client refuses it and the mutation stays
unacknowledged. `AcknowledgedCheckpointIsSigned` requires every accepted
acknowledgement to pin the signed plan's manifest head and to name that same
head, so the model tells the hash comparison apart from blind acceptance.

Two negative controls disable one guard each. The first removes the client
permission check. A read-only signer then creates a plan that a dishonest
server can echo into an acknowledgement. The SDK regressions exercise valid
signed projections and require refusal before submission; document creation
must also leave a visible terminal failure.

The second (`CheckAcknowledgedHead = FALSE`, control
`ack-accepts-unsigned-head`) accepts a response without comparing its hashes:
the client still pins its own plan, but now records as committed a head the
server says it did not commit, violating `AcknowledgedCheckpointIsSigned`.
[`sync_container_security_tests.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_container_security_tests.rs)
covers the same mismatches against signed plans.
