# Verified root and system destinations

[`SystemDestination.tla`](./SystemDestination.tla) models verified root and
system destinations. An untrusted listing claims a root edge and a system slot.
A client may merge pre-login content only into its session's own verified root.
System writes must use the signed slot in its required topology: organization
metadata has an independent root, while other slots are direct root children.
Minting either requires administrator authority, so an ordinary writer cannot
create a decoy.

| Model action or predicate | Production seam |
| --- | --- |
| `SelectView` / `PreserveSessionAcknowledgment` | [`restoreSessionRoots`](../../../packages/client-sdk/src/client/session/sessionRootAuthority.ts) and [`mergeSessionContext`](../../../packages/client-sdk/src/client/session/sessionContext.ts) preserve identity-bound acknowledgements independently of view selections |
| `Hydrate` / `VerifyDestination` | [`fetch_and_verify_container_projection`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_trust.rs) and [`verify_container_writer_projection`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_verify.rs) verify the projection and read its signed fields |
| `MergeRoot` / `RequireSessionRoot` / `RequireRootScope` | [`select_root_work`](../../../packages/core/crates/tearleads-runtime/src/sync/intents/sync_intent_roots.rs) checks the session root binding before [`reconcile_local_root_container`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/local_root_reconcile_fold.rs) verifies the signed organization and root topology via [`verify_root_reconciliation_target`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/local_root_reconcile.rs) |
| `MergeRoot` / `RequireRootCreator` | `verify_root_reconciliation_target` and [`verify_system_reconciliation_target`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/local_root_reconcile.rs) walk the verified container manifest history via [`trace_create_manifest_signer`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/local_root_reconcile.rs) and require the epoch-1 create of the root (and system child) to be signed by the session user, and `require_personal_root` requires the root of a personal organization (the model leaves this condition out), before [`reconcile_local_root_container`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/local_root_reconcile_fold.rs) or [`reconcile_local_system_container`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/local_root_reconcile_fold.rs) folds local data |
| Local destination lookup and restart self-healing (boundary assumption) | [`fold_local_container`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/local_root_reconcile_fold.rs) persists verified root and system bindings to `verified_session_roots` via [`upsert_verified_session_root`](../../../packages/core/crates/tearleads-client/src/repos/containers.rs) and any root-key-signed epoch-1 personal-root creation statement to `personal_root_proofs` in the same savepoint exclusively after full cryptographic verification; [`own_root_on_record`](../../../packages/core/crates/tearleads-engine/src/sync/trust/session_root.rs) and [`find_known_root`](../../../packages/core/crates/tearleads-engine/src/sync/trust/session_root.rs) also verify `personal_root_proofs` offline via [`verify_personal_root_proof`](../../../packages/core/crates/tearleads-engine/src/sync/trust/session_root_proof.rs) against the unlocked identity's root signing key; [`WasmSyncRuntime.refresh_root_lane`](../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_root_refresh_runtime.rs) and [`WasmSyncRuntime.on_parent_lane_completed`](../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_root_refresh_runtime.rs) drive root and root-child lane listings on refresh and startup |
| `Login` / `RefuseRootSwap` | [`accept_served_root`](../../../packages/core/crates/tearleads-engine/src/sync/trust/session_root.rs) compares the root a sign-in, renewal, recovery, or pairing names with the verified one, keeps the verified one, and records an incident; [`verify_organization_root`](../../../packages/core/crates/tearleads-engine/src/sync/trust/session_root.rs) is the only other writer (and also persists/backfills `personal_root_proofs`), after the signed history passed. [`acknowledgeSessionRoot`](../../../packages/client-sdk/src/client/session/sessionRootAuthority.ts) takes the engine's answer alone, and `restoreSessionRoots` binds stored roots to the active signing fingerprint and user |
| `RestoreBackup` / `PreserveAcknowledgmentsOnRestore` | `prepareForRestoreReload` rewrites the session with [`restoreReloadCryptoSessionContext`](../../../packages/app/src/providers/crypto/localCryptoSessionPersistence.ts), signed out but keeping its acknowledgements (from the saved record when the live session has not loaded it), [`clearRestoredLocalCaches`](../../../packages/app/src/providers/db/clearRestoredLocalCaches.ts) leaves sessions in place, and [`merge_preserved_regular_rows`](../../../packages/core/crates/tearleads-engine/src/backup/device_tables.rs) keeps the device's own `verified_session_roots` while ignoring any file rows and merges `personal_root_proofs` and `superseded_container_bindings` monotonically so a new device verifies its personal root offline before first sign-in without weakening existing shared-organization root pins |
| `MoveDestination` / `PreserveDestinationIdentity` | [`verifyContainerAccessManifest`](../../../packages/crypto/src/keying/containerAccess/containerAccess.ts), answered by the Rust core's [move rule](../../../packages/core/crates/tearleads-core/src/keying/container/grants/change.rs), forbids moves of roots and system containers |
| `UseSystem` / `RequireSystemScope` | [`ensure_system_container`](../../../packages/core/crates/tearleads-engine/src/editing/container_mutations.rs) and [`find_existing_system_container`](../../../packages/core/crates/tearleads-engine/src/editing/container_mutations.rs) (called by [`ensureEngineSystemContainer`](../../../packages/client-sdk/src/engine-workflows/containers/engineSystemContainerOps.ts)) select the authenticated slot in the active organization and acknowledged root |
| `CreateSystem` / `RequireSystemAdministrator` / `RequireSystemTopology` | [`verifyContainerAccessManifest`](../../../packages/crypto/src/keying/containerAccess/containerAccess.ts), answered by the Rust core's [system topology check](../../../packages/core/crates/tearleads-core/src/keying/container/grants/verify.rs), permits only the organization-derived metadata slot at a root; its [create rule](../../../packages/core/crates/tearleads-core/src/keying/container/grants/transition.rs) requires administrator authority and complete root parent paths for all other slots |

The model has four candidate identities, two creator roles, shared/private
variants, two authenticated slot roles, and three positions (root, root child,
or nested child). The metadata role means the signed slot exactly matches the
digest derived from the signed organization ID; an unsigned slot claim cannot
select this role. `MetadataRootCreationAllowed` also prevents a vacuous repair
that rejects every independent metadata root. Signature checks and organization
matching are abstracted by the verified manifest boundary. Hydration rejects
invalid topology, and `SystemWritesUseValidTopology` covers its use boundary.
A metadata root remains a system destination and never becomes the session root
for pre-login content. Classification does not advance write-authority
[checkpoints](../../../docs/glossary/sync.md#checkpoint) or require KEK decryption;
actual writes verify current authority separately. Root and system parent edges
cannot move, and signed slots are immutable. It models one classification
snapshot, not network availability, listing completeness, cache lifetime, or
authoring races. Root identity comes from server acknowledgements and must also
match a signed parentless manifest; an unsigned login response alone is
insufficient to make an ordinary shared folder a root.

Each of the eleven guards has a negative control. The shared-system invariant
keeps extra recipients from becoming a reason to refuse a legitimate Trash or
Contacts destination. Runtime regressions exercise forged listing fields using
real signatures and SQLite persistence, including an ordinary container and a
legitimate system container. The crypto
authorization matrix separately covers an additional direct recipient.

The SDK caches the immutable role and metadata id of every verified container,
with a bounded per-database cache scoped by organization and container identity.
Only roots and system containers also cache their fixed parent, and verified
personal roots and direct root system children are additionally persisted in
`verified_session_roots` for cold-start destination lookups and post-merge
same-org folds (pre-auth merges and stale-root recovery continue to require a
live in-memory verified role). Grant, key and ordinary-container parent state
are never cached by this classifier. Ordinary children require signed metadata
bindings before hydration. The model covers root/system classification and
immutability for reuse; metadata-target authentication, the locally held
organization/metadata binding, durable restart roles, and cache eviction are
covered by runtime tests, not by this model.

Session root acknowledgements are stored separately from the local root
awaiting reconciliation. The model takes the root of a first login as given. The
client is stricter: it acknowledges that root only once the engine has verified
it, and new documents go to the local root until then. Reconciliation updates
the view after moving local document references. Local bootstrap and view
selection cannot replace the acknowledgement. Encrypted session persistence
retains the per-organization acknowledgements under the signing fingerprint, and
a backup restore keeps them: it rewrites the session signed out, with no pinned
root, before reloading (`RestoreBackup`; the negative control
`restore-clears-root-acknowledgements` reproduces a restore that clears them).
Before the live session has loaded the saved record, the rewrite reads that
record instead. A rewrite that fails, or waits more than five seconds behind a
stalled session write, drops the record and logs why. That failure path is the
negative control's restore and is not part of the checked configuration.
Registration and organization creation record the root that the device has just
signed; organization switching selects among verified roots without trusting
listing roots.

The login response is unsigned, so two further rules bind the root it names. A
different root id for an organization whose root is known is refused and recorded
as a security incident, once for each folder. Independently, a root of the
user's own organization is acknowledged, and becomes the pre-login merge target,
only when its verified epoch-1 `container.create` was signed by the session user,
whose identity this device pinned from its own keys. The user's device signed
that root, so one created by anyone else is a substitution however it is
granted. The signer is checked in the state the event cites, so a device removed
since still counts. The root of an organization that somebody else may have
founded is taken from the first projection that verifies, and then kept. The
lineage is already verified when the [head](../../../docs/glossary/sync.md#head)
is, and the creator check also runs on cached role reuse. The model keeps
`rootCreatorIsUser` as an unconstrained boolean and `Login` as a free action;
the negative controls flip each rule alone.

A missing root row does not relax destination scope: slot lookup still checks
the active organization and any acknowledged root id before choosing a target.

Every listed root role is verified, including roots of organizations first seen
on this device. Those roots can serve their own organization system flows without
becoming the session's personal merge destination. Root lookup uses the unique
verified root in such an organization; pre-login reconciliation and stale-root
recovery continue to require an explicit session acknowledgement.

Slot creation covers metadata roots, ordinary root children, and invalid
combinations of role and position. The crypto regressions permit the exact
organization metadata root and reject other root slots, metadata children,
grandchildren, and truncated proofs that present non-root parents as roots.
The metadata root has explicit Admins and Members grants and independent keys;
those recipient and key-verification rules are outside this destination model.
