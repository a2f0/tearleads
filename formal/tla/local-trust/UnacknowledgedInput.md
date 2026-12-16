# Unacknowledged server input and local intent

[`UnacknowledgedInput.tla`](./UnacknowledgedInput.tla) checks that an unsigned
listing cannot adopt a pending document create or redirect its queued edits, and
that login cannot change an already acknowledged user ID for the same signing
identity.

| Model action or predicate | Production seam |
| --- | --- |
| `Discover` | [`resolve_discovered_doc_record`](../../../packages/core/crates/tearleads-engine/src/sync/executor_doc_adopt.rs) and [`adopt_local_only_document_on_discovery`](../../../packages/core/crates/tearleads-engine/src/sync/executor_doc_adopt.rs) (via [`find_discovery_adoption_candidate`](../../../packages/core/crates/tearleads-engine/src/sync/executor_doc_adopt_move.rs)) only bind a discovered summary to a local-only document inside that container or matching a single recorded prior create target whose deterministic id (`derive_stable_document_id`) or recovery document id matches, deferring ambiguous multi-target creates and otherwise leaving pending local creates unchanged |
| `DeferLinkDiscovery` / `linkedScope` | [`apply_document_lane_page`](../../../packages/core/crates/tearleads-engine/src/sync/containers_docs.rs) and [`hold_container_document_tombstones`](../../../packages/core/crates/tearleads-client/src/repos/container_reconcile.rs) protect pending `LocalIntentLane.DocumentPlacement` intents in `local_intents` across single and batched discovery |
| `VerifyCreate` | [`adopt_conflicted_document_manifest`](../../../packages/core/crates/tearleads-engine/src/sync/executor_doc_adopt.rs) checks [`classify_birth_manifest_match`](../../../packages/core/crates/tearleads-engine/src/sync/executor_doc_adopt_move.rs) against the document's signed create after verifying the projection via [`fetch_and_verify_document_projection`](../../../packages/core/crates/tearleads-engine/src/sync/executor_trust.rs) |
| `SwitchIdentity` | [`IdentityService.setKeyPairs`](../../../packages/client-sdk/src/client/identity/index.ts) changes the active signing identity |
| `BeginLogin` / `FinishLogin` / `CheckLoginIdentity` | [`loginViaEngine`](../../../packages/client-sdk/src/engine-workflows/auth/engineAuthActions.ts) captures `identitySnapshot` and checks `isCurrent` before `finalizeEngineLogin` calls [`applyAuthenticatedEngineSession`](../../../packages/client-sdk/src/engine-workflows/auth/engineAuthSessionHelpers.ts), dropping a login that finishes under another identity |
| `EnforceLoginBinding` | [`SessionIdentityAcknowledgments.assertMatches`](../../../packages/client-sdk/src/client/session/sessionIdentityTrust.ts) runs before pinning login's user ID |
| `HostRestore` / `CheckRestoreIdentity` | [`useRestorePersistedSession`](../../../packages/app/src/providers/crypto/CryptoSessionProvider.tsx) compares the live signing fingerprint before applying persisted context |
| `acknowledged` | [`SessionIdentityAcknowledgments.remember`](../../../packages/client-sdk/src/client/session/sessionIdentityTrust.ts) (called by [`EngineShellSession`](../../../packages/client-sdk/src/client/session/engineShellSession.ts)) records successful auth and host-restored context |

The configuration has two identities, two user IDs, and two document scopes.
It begins with one restored identity acknowledgment; the other identity may
establish its first binding. TLC explores repeated login attempts, switching
identities while login is pending, unsigned discovery, and verified adoption.
Failed create verification is modeled as taking no adoption step.
It checks that adoption preserves the verified intended scope, that no
existing acknowledgment changes, and that a login finishing after an identity
switch never acknowledges its user for the new identity
(`LoginsKeepIdentity`). The five vulnerable rules have registered negative
controls; `CheckLoginIdentity = FALSE` binds the first login's user to an
identity that never authenticated. A pending container create has its own model,
[`ContainerCreateAdoption.tla`](./ContainerCreateAdoption.tla), since its
adoption and owed move share no state with these rules. What the verified
scope is once honest peers moved, deleted or linked the document, or rekeyed
its folder, before the retry is in
[`DocumentCreateAdoption.tla`](./DocumentCreateAdoption.tla).

The identity abstraction is a signing-key fingerprint within one SDK client's
[API trust domain](../../../docs/glossary/principals.md#identity-trust-domain).
Host-restored context is trusted and was loaded from encrypted storage keyed by
that fingerprint. Unacknowledged local user selections and failed registration
pins
are not acknowledgments. The model does not prove cryptography, storage
encryption, first-contact identity assignment, legitimate relinking after
adoption, or later document synchronization. The private-key consistency check
sits below this model's cryptographic abstraction; its regression uses real
ML-KEM envelopes, including a forged public-key part.
