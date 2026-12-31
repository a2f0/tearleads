# Member identity commitments

[`MemberIdentityCommitment.tla`](./MemberIdentityCommitment.tla) checks the
commitment boundary for both group and organization projections (#2847). A
continuing user has one complete identity bundle, not just a KEM fingerprint.
It complements [durable pins](./identity/DurableIdentityBinding.md) and supplies
the collision-free commitment premise of
[identity-chain admission](./MemberIdentityChain.md).

| Model action or predicate | Production seam |
| --- | --- |
| `Fingerprint` / `BindCompleteBundle` | [`computeUserIdentityBundleFingerprint`](../../../packages/crypto/src/identity/userIdentityBundle.ts) hashes the canonical identity-link tuple, including deployment domain, user ID, suite tags, signing key and KEM key |
| `Projection` / `BindProjection` | The Rust core's [`PrincipalProjectionMember`](../../../packages/core/crates/tearleads-core/src/keying/principal/items.rs) writes `identityBundleFingerprint` into the text of the projection; [`computePrincipalProjectionRoot`](../../../packages/crypto/src/principalState/principalState.ts) hashes it and [`encodeUnsignedPrincipalState`](../../../packages/crypto/src/principalState/principalState.ts) signs the root |
| `Receive` / `AcceptedBundleIsCommitted` | [`normalizePrincipalPolicyStateChainEntry`](../../../packages/crypto/src/keying/principalPolicy/principalPolicyChainEntry.ts) (backed by the Rust [entry normalizer](../../../packages/core/crates/tearleads-core/src/keying/principal/policy/entry.rs)) checks the signed projection; [`assert_identity_commitment`](../../../packages/core/crates/tearleads-engine/src/admin/roster_vouching.rs) compares its bundle hash with the locally pinned full identity when a user is admitted, and [`check_member`](../../../packages/core/crates/tearleads-engine/src/sync/trust/recipient_checkpoints.rs) does so before a principal's key is wrapped for a member |
| `Continue` / `CheckContinuingIdentity` | API transition validation calls [`getPrincipalPolicyTransitionMismatch`](../../../packages/crypto/src/keying/principalPolicy/principalPolicyTransition.ts) / [`getPrincipalMemberIdentityMismatch`](../../../packages/crypto/src/keying/principalPolicy/principalPolicyTransition.ts); client history verification enforces the same continuing-member check in the Rust [transition checker](../../../packages/core/crates/tearleads-core/src/keying/principal/policy/transition.rs) |
| `ContinuingIdentityIsImmutable` | `member_identity_changed` becomes a client `hash_mismatch` rather than allowing an authorized writer to replace a continuing member's identity |
| `MembershipRoot` | [`computePrincipalMembershipRoot`](../../../packages/crypto/src/principalState/principalState.ts) still commits only the user-ID set; [`computePrincipalMemberEnvelopesRoot`](../../../packages/crypto/src/principalState/principalMemberEnvelopes.ts) retains the existing envelope commitment |
| (boundary assumption) | [`normalizePrincipalProjectionMembers`](../../../packages/crypto/src/principalState/principalState.ts) requires a lowercase 64-character `identityBundleFingerprint`; [`assertPrincipalIdentityBundles`](../../../packages/api/src/workflows/principals/principalIdentityBundles.ts) recomputes it from registered public keys in the configured deployment trust domain |

The concrete sources are
[`userIdentityBundle.ts`](../../../packages/crypto/src/identity/userIdentityBundle.ts),
[`principalState.ts`](../../../packages/crypto/src/principalState/principalState.ts)
over the Rust core's
[`keying/principal`](../../../packages/core/crates/tearleads-core/src/keying/principal/mod.rs),
[`principalPolicyChainEntry.ts`](../../../packages/crypto/src/keying/principalPolicy/principalPolicyChainEntry.ts)
over the Rust core's
[`entry.rs`](../../../packages/core/crates/tearleads-core/src/keying/principal/policy/entry.rs)
and [`transition.rs`](../../../packages/core/crates/tearleads-core/src/keying/principal/policy/transition.rs),
[`principalPolicyTransition.ts`](../../../packages/crypto/src/keying/principalPolicy/principalPolicyTransition.ts),
[API transition validation](../../../packages/api/src/access/shared/internal/principals/principalStateValidation.ts),
[API registered-key validation](../../../packages/api/src/workflows/principals/principalIdentityBundles.ts),
and [chain admission](../../../packages/core/crates/tearleads-engine/src/admin/roster_vouching.rs).
The map checker verifies symbol existence, not call-site equivalence.

## Bounds and negative controls

The configuration explores both principal kinds, one continuing member, and
seven symbolic bundles: the original plus one independent change to each of
six components. Hash equality is represented by tuple equality, not by SHA-256
execution. Suite-tag alternatives model changes to the encoded commitment,
not additional wire suites the implementation accepts. The user-ID slot in a
bundle may be substituted while the projection's member ID remains fixed;
that must not authenticate as the original member.

`AcceptedBundleIsCommitted` requires every delivered bundle accepted under a
signed projection to equal the committed bundle. The action property
`ContinuingIdentityIsImmutable` forbids replacement by any successor for the
same member. The fixed `MembershipRoot` makes explicit that the identity is
committed through the projection, not by expanding the membership set or
changing envelope semantics.

The [negative-control registry](../../../scripts/protocol/negative-controls/protocolMemberIdentityNegativeControls.ts)
contains three independent controls:

- `identity-bundle-only-binds-kem`: drop the other tuple components;
  `AcceptedBundleIsCommitted` must fail.
- `identity-bundle-missing-projection`: omit the fingerprint from the signed
  projection; the same invariant must fail.
- `identity-bundle-continuing-replacement`: remove the transition comparison;
  `ContinuingIdentityIsImmutable` must fail.

The positive configuration has 14 generated / 4 distinct states and graph
depth 2 with the pinned TLC toolchain. Each control produces its named
violation, not a parser error or an unrelated invariant failure.

## Boundary

This checks the abstract guard and commitment dependency, not canonical JSON,
key decoding, hash collision resistance, suite validation, signature security,
SQL atomicity, API registered-key reads, or restore-format enforcement. Roles,
principal-key rotation, and member removal/re-addition are outside this small
model; the chain model handles distinct membership intervals. No legacy
projection or migration path is admitted. Production tests, not TLC, must
establish that malformed fingerprints fail and that both API and client invoke
the shared transition check.

## Implementation trace projection

`bun run check:member-identity-projection` (part of `check:fast`, backed by
[`scripts/protocol/checkMemberIdentityProjection.ts`](../../../scripts/protocol/checkMemberIdentityProjection.ts)
and
[`scripts/protocol/memberIdentityTraceModules.ts`](../../../scripts/protocol/memberIdentityTraceModules.ts))
runs
[`memberIdentityCommitmentProjection.test.ts`](../../../packages/client-sdk/src/data/keyingProjectionVerification/memberIdentityCommitmentProjection.test.ts)
against the real `@tearleads/crypto` / Rust `@tearleads/core` verifiers
(`computeUserIdentityBundleFingerprint`, `verifyPrincipalPolicyBundle`, and
`getPrincipalPolicyTransitionMismatch`) for both `group` and `organization`
projections across `original` and all six single-field mutations on `Receive`
and `Continue`, checks each trace with TLC, and requires five flipped-outcome
negative controls to deadlock. The `domain`, `user`, `signingKey`, and `kemKey`
mutations call `computeUserIdentityBundleFingerprint` directly; because
production only accepts the wire suites `ML-DSA-87` and `ML-KEM-1024`, the
`signingSuite` and `kemSuite` alternatives hash the canonical
`tearleads.identity-link.v1` JSON tuple directly (after asserting byte-for-byte
agreement with `computeUserIdentityBundleFingerprint` on the production suites)
and pass those fingerprints to the real projection and transition verifiers.
