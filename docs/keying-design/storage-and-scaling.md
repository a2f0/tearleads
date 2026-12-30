# Keying Design: Storage And Scaling

Part of the [keying design](../keying-design.md).

## Storage State

Core server tables:

- `user_device_states`
- `user_devices`
- `user_root_identity_pops`
- `transparency_logs`
- `transparency_log_pending_leaves`
- `transparency_log_entries`
- `transparency_log_object_tips`
- `transparency_log_tiles`
- `principal_states`
- `principal_state_payloads`
- `principal_membership_projection`
- `principal_member_envelopes`
- `principal_history_progress`
- `principal_history_index_nodes`
- `principal_directory_bindings`
- `access_events`
- `access_manifests`
- `access_manifest_heads`
- `container_key_epochs`
- `container_key_wraps`
- `document_content_key_epochs`
- `document_content_key_targets`
- `document_content_write_headers`
- `document_manifest_observations`
- `blob_content_key_epochs`
- `blob_content_key_targets`
- `blob_content_write_headers`
- `blob_audit_objects`
- `blob_deletion_document_provenance` (transient post-pruning
  `(blob_id, organization_id, document_id)` links cleared on physical deletion,
  document purge, or organization purge; never proof of access on its own)

Projection/cache tables include:

- `access_manifest_container_grant_projection`
- `access_manifest_principal_head_projection`
- `access_manifest_document_link_projection`
- `attachment_bindings`

Identity pins and monotonic checkpoints live in client-local storage; the
server stores signed user device chains in `user_device_states` and
`user_devices`, and implements the Gate 2 transparency-log schema
(`transparency_logs`, `transparency_log_pending_leaves`,
`transparency_log_entries`, `transparency_log_object_tips`,
`transparency_log_tiles`, `user_root_identity_pops`), read/proof/monitor
routes, pending-leaf sequencer, checkpoint signing, external C2SP witnessing,
`root_identity_pop` registration/readback, and business-route pending-leaf
writers. Gate 3 adds durable Rust client `transparency_log_pins` (with `.tbu`
backup security-anchor merge), fail-closed `tearleads-engine` proof
verification across sync, auth, and admin routes (verified in witnessed
live-API parity and `tearleads-sim`), and host trust-manifest wiring across
`@tearleads/client-sdk`, web, Electrobun, and Capacitor foreground/headless
sync (staging/production manifest publication and external witness rollout
remain pending).

Projection tables are caches; the verifier must be able to reject a projection
that does not match signed manifests.

## Scaling Model

The design relies on not propagating access changes into every descendant
document/blob row.

Expected costs:

| Operation | Expected write cost |
| --- | --- |
| Create container | `O(1)` plus parent manifest verification and one container KEK epoch. |
| Additive share on container | `O(new recipient key wraps)`; no document/blob rewrite. |
| Revoke on container | `O(remaining direct wrap targets)` plus one new container KEK epoch (`O(keyEpoch)` sealed keyring) and carried rekeys for descendants above directly granted containers and multi-linked document containers (up to 1,024 — 256 inline or promoted atomically from 64-entry stages — enforced structurally at share/link/move); other descendants rekey lazily before future writes. |
| Move container | `O(1)` manifest/key update (`O(keyEpoch)` sealed keyring) plus carried rekeys for descendants above directly granted containers and multi-linked document containers (up to 1,024 — 256 inline or promoted atomically from 64-entry stages — enforced structurally at share/link/move); other descendants rekey lazily. |
| Link document to container | `O(number of linked containers for that document)` for key wrapping, plus an org-wide carried-rekey cap check over current manifest heads when the link leaves `>= 2` containers. |
| Document write | `O(number of linked containers for that document)`, not `O(users)`. |
| Blob attach/write | `O(number of active document/container target domains for that blob)`, not `O(users)`. |

For tens of thousands of folders/documents and up to roughly 1000 users, this
is viable if these constraints hold:

- Most documents are linked to a small number of containers.
- Most blobs have a small number of active bindings.
- Container KEKs inherit through parent KEK edges so ancestor additive shares do
 not require descendant key rewrites.
- Group grants target principal KEKs, not every user directly.
- The API maintains projection indexes for listing and search, but encryption
 decisions are made from verified manifests.

The scaling cliff to avoid is embedding expanded effective recipients or
descendant document references inside container manifests. A container manifest
should commit to direct grants and parent/key edges, not the full subtree or all
linked documents.

With 1000 users, direct user grants on a container are still acceptable for
small shares, but organization-wide sharing should go through the reserved
`Members` group or another group principal key. Otherwise an additive grant can
still be `O(1000)` key wraps, which is manageable occasionally but should not
be the default hot path.

The main residual cost is lazy rekey after revocation. A subtractive change on a
high-level container can force future writes in a large subtree to first
materialize post-revocation descendant KEK epochs. The levels above a directly
granted container are re-keyed with the rotation itself; everything else is
first-writer-wins lazy materialization. The security rule is that future writes
must not continue under a KEK chain reachable by the revoked principal.

## Protocol Surface

The protocol covers:

1. Canonical encodings and shared verifier APIs for Keying objects.
2. Signed access event and manifest types for containers, document link sets,
 and attachment binding events.
3. Principal-policy state storage, admin-signer checks,
 [member envelopes](../glossary/keys.md#member-envelope), and local checkpoint
 verifier primitives.
4. Container KEK epoch/wrap storage and target derivation.
5. Document create/sync with document KEK targets and signed write headers.
6. Signed document link/unlink manifests and multi-container target validation.
7. Blob attachment binding/detach with blob KEK targets and staged blob
 write headers.
8. Document DEK predecessor bridges and sealed keyrings, and the attachment
 blob registry for signed write paths.

Deployment boundaries:

1. Verifier outputs are required before encryption and decryption decisions;
 workflows that bypass them are outside the protocol guarantee.
2. Offline structural creation depends on signed local intents until the server
 accepts authoritative manifests and KEK targets.
3. Gate 1–3 transparency log publication, witnessing, durable client
   `transparency_log_pins`, and fail-closed proof verification are implemented
   and verified in witnessed live-API parity
   ([transparency architecture ADR](./transparency-adr.md),
   [#3771](https://github.com/a2f0/tearleads/issues/3771)); live enforcement
   activates in staging and production as pinned tier trust manifests and
   external C2SP witnesses roll out.
4. First-contact identity trust depends on identity links exchanged out of
 band, invitations, key transparency, or another external trust root.

## Required Invariants

- An honest client can derive document/blob key targets without trusting
 API-authored recipient lists.
- A forged object grant cannot make an honest client encrypt to a new
 recipient without an authorized signature.
- Additive share on an ancestor does not rewrite descendant document/blob
 content-key bundles.
- Subtractive change prevents future writes under KEK epochs reachable by the
 removed subject.
- Multi-linked documents require all linked container KEK targets.
- Blob writes and attachment commits cannot drop targets for other active
 signed bindings.
- A read-only recipient cannot produce a content write that passes
 [`verifyWriteHeader`](../../packages/crypto/src/keying/writeHeader/writeHeader.ts),
 even when they can decrypt the current content key.
- Concurrent/offline writers cannot reuse an AEAD key/nonce pair for two
 different content records under the same content-key epoch.
- Local child creation under a local-only parent queues without inventing a
 server access hash.
- Clients enforce exact durable identity pins and monotonic checkpoints for
 principal policies and object manifests.
- Regression coverage includes malicious API fixtures for forged grants,
 swapped keys, omitted targets, stale manifests, split projection rows, and
 key-epoch reuse after membership shrink.
