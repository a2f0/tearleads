# Organization directory key

[`OrganizationDirectoryKey.tla`](./OrganizationDirectoryKey.tla) models the
organization policy's key across directory writes. The organization policy
mirrors the Admins projection; every group create, group policy commit and
group delete writes a directory successor.

| Model action or predicate | Production seam |
| --- | --- |
| `Unchanged` / `KeepOrRotate` | [`build_organization_directory_successor_policy`](../../../packages/core/crates/tearleads-engine/src/admin/policy_mutations_grants.rs) keeps the key, epoch and predecessor envelopes when the Admins projection and target epochs are unchanged, or rotates when [`unwrap_principal_secret_with_key`](../../../packages/core/crates/tearleads-engine/src/admin/policy_member_keys.rs) cannot recover the signed key |
| `verifiable` / `VerificationChanges` | [`unwrap_principal_secret_with_key`](../../../packages/core/crates/tearleads-engine/src/admin/policy_member_keys.rs) returns the key only when the device holds a matching KEM secret, an envelope opens, and [`principal_secret_matches_public_key`](../../../packages/core/crates/tearleads-engine/src/admin/policy_member_keys.rs) matches it to the signed key |
| `Grow` | `build_organization_directory_successor_policy` unwraps the held key via `unwrap_principal_secret_with_key`, which checks it against the signed key, and wraps it only for the added admins |
| `Shrink` / `RotateOnShrink` | Any removed or changed member rotates to a fresh key wrapped for every remaining admin; [`getPrincipalPolicyTransitionMismatch`](../../../packages/crypto/src/keying/principalPolicy/principalPolicyTransition.ts) (`shrink_without_key_rotation`) refuses a shrink that keeps the key |
| `learned` | Each envelope [`wrapDekForRecipients`](../../../packages/crypto/src/encapsulation/wrapDek.ts) (or [`wrap_principal_secret_for_members`](../../../packages/core/crates/tearleads-engine/src/admin/policy_member_keys.rs)) produces is served to its admin and cannot be withdrawn, so a user keeps every key epoch it ever unwrapped |
| `RemovedAdminLacksCurrentKey` | Revocation by rotation: `build_organization_directory_successor_policy` wraps the fresh key through `wrap_principal_secret_for_members` for the remaining admins only |
| `AdminsHoldCurrentKey` | `build_organization_directory_successor_policy` re-serves the predecessor's signed envelopes and `wrap_principal_secret_for_members` wraps the held key for each added admin |

Bounds are three users and four key epochs. The action property
`EpochHeldUnlessShrink` requires every write that removes no admin to keep the
epoch while the writer can verify the held key. Two negative controls:
`RotateOnShrink = FALSE` keeps the key on a removal and violates
`RemovedAdminLacksCurrentKey`; `KeepWhenVerifiable = FALSE` rotates on every
write and violates `EpochHeldUnlessShrink`.

The model treats every envelope as opening for its admin. The SDK checks
only the signer's own envelope before keeping a key (without the signer's key
it always rotates), so a co-admin envelope that a faulty author wrapped
wrongly is carried forward until the next rotation; nothing consumes the
organization key, and every removal rotates.

Signatures, the directory payload, and the group keys are outside the model;
the transition rule and the builder are covered by
`principalPolicyTransition` tests and
[`admin_policy_tests.rs`](../../../packages/core/crates/tearleads-engine/src/admin/tests/admin_policy_tests.rs).
