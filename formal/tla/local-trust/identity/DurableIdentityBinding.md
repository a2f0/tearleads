# Durable identity binding

[`DurableIdentityBinding.tla`](./DurableIdentityBinding.tla) checks that a new
session cannot let the API bind a previously pinned signing fingerprint to
another user in the same
[trust domain](../../../../docs/glossary/principals.md#identity-trust-domain), and
that direct identity admission and new roster enrollment require a pin
established by an identity link or this device's own keys (#2695). Existing
Members may separately qualify through operation-local
[identity-chain admission](../MemberIdentityChain.md) (#2847); that proof does
not change persistent provenance.

| Model action or predicate | Production seam |
| --- | --- |
| `Login` / `CheckPinCompare` | [`upsert_trusted_user_identity_pin`](../../../../packages/core/crates/tearleads-client/src/repos/identities/identity_pins.rs) compares or inserts the pin inside one `run_in_savepoint` transaction; an exact repeat at equal or lower provenance returns the stored row unchanged |
| `CheckReverseBinding` | `upsert_trusted_user_identity_pin` refuses a signing key already bound to another user unless a verified `Link`/`SelfPin` evicts an unverified `Observed` holder; [`TRUSTED_USER_IDENTITY_PINS`](../../../../packages/core/crates/tearleads-client/src/schema/tables/identities_and_devices.rs) (`trusted_user_identity_pins`) backs it with a unique index |
| `Reboot` | [`SessionIdentityAcknowledgments`](../../../../packages/client-sdk/src/client/session/sessionIdentityTrust.ts) holds only in-memory acknowledgments, while `trusted_user_identity_pins` persists |
| `SigningFingerprintsHaveOneUser` | [`get_bound_user_id_for_signing_key`](../../../../packages/core/crates/tearleads-client/src/repos/identities/identity_pins.rs) finds at most one user per signing key |
| `PinCompare` / `RaiseProvenanceOnly` / `ProvenanceOnlyRises` | `upsert_trusted_user_identity_pin` keeps verified keys immutable and raises `provenance` along [`IdentityPinProvenance`](../../../../packages/core/crates/tearleads-client/src/repos/identities/identity_pins.rs) (`Observed`, `Link`, `SelfPin`), never lowering it; a verified `Link` or `SelfPin` may supersede an unverified `Observed` row |
| `Login` | [`self_pin_root_identity`](../../../../packages/core/crates/tearleads-engine/src/auth/device_chain_pins.rs) pins the user's own local keys as `SelfPin` |
| `Resolve` | [`fetch_and_pin_user_identity`](../../../../packages/core/crates/tearleads-engine/src/sync/trust/auth.rs) pins a server answer as `Observed`; [`verifyEngineIdentityLink`](../../../../packages/client-sdk/src/engine-workflows/auth/engineIdentityLinks.ts) and [`fetch_and_pin_verified_user_identity`](../../../../packages/core/crates/tearleads-engine/src/sync/trust/auth.rs) compare an independently received identity link and pin it as `Link` |
| `Admit` / `CheckAdmissionProvenance` | [`resolveEngineVerifiedIdentity`](../../../../packages/client-sdk/src/engine-workflows/auth/engineIdentityLinks.ts) and [`prepare_import_verified_user`](../../../../packages/core/crates/tearleads-runtime/src/org/commands_remote_org_identity.rs) (`pinOnly`) read the pin without writing it and refuse `Observed` with [`UnverifiedUserIdentityError`](../../../../packages/client-sdk/src/data/trustedUserIdentity/admission.ts) |
| `AdmittedUsersAreLinked` | direct identity admission uses `resolveEngineVerifiedIdentity`; new roster enrollment retains this self/link gate |
| `WarmupFetch` / `HoldBeforeVerify` / `held` | [`PeerChainWarmupStep`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_peer_warmup.rs) (`holding`) stages newly fetched identities in [`HeldPeople`](../../../../packages/core/crates/tearleads-engine/src/sync/trust/held_people.rs) instead of persisting them directly to `organization_observed_identity_pins` |
| `VerifyHeld` / `orgObservedPins` / `verifiedOrgUsers` / `OrgObservedPinsAreVerified` | [`HeldPeople.store_vouched`](../../../../packages/core/crates/tearleads-engine/src/sync/trust/held_people.rs) persists only identities vouched by [`VouchedUsers`](../../../../packages/core/crates/tearleads-engine/src/sync/trust/vouched_users.rs) via [`upsert_org_observed_identity_pin`](../../../../packages/core/crates/tearleads-client/src/repos/identities/org_identity_pins.rs) |
| `OrgObservedFingerprintsHaveOneUser` | [`get_bound_user_id_for_org_signing_key`](../../../../packages/core/crates/tearleads-client/src/repos/identities/org_identity_pins.rs) enforces that each signing key binds at most one user in `organization_observed_identity_pins` |
| `RejectHeld` | [`HeldPeople.store_in`](../../../../packages/core/crates/tearleads-engine/src/sync/trust/held_people.rs) and [`VouchedUsers.reject_disproved`](../../../../packages/core/crates/tearleads-engine/src/sync/trust/vouched_users.rs) discard unvouched or disproved candidates without persisting them |

`Login` models the savepoint transaction in `upsert_trusted_user_identity_pin`
and publication after `self_pin_root_identity` succeeds. The existing user pin
must match, and the reverse fingerprint lookup must not name another user. A
repeat whose stored pin already matches, holds the key alone, and ranks at or
above the candidate's provenance writes nothing, so its committed read is the
same `Login` step with no state change. The unique SQLite index enforces the
same reverse mapping for concurrent database clients. `Reboot` discards volatile
session acknowledgments and in-memory `held` warmup candidates while retaining
durable global and organization-observed pins. Refused attempts leave state
unchanged.

`PinCompare` is the shared compare-or-insert: `Login` runs it with `self`
provenance and then publishes the session, and `Resolve` runs it with
`observed` (a server answer for a user signed state references) or `link` (a
verified identity link) without publishing anything. Matching keys keep the
stored row and raise its provenance when the candidate ranks higher
(`observed` < `link` < `self`). Verified (`link`/`self`) keys never change and
may supersede or evict an unverified `observed` row for the same user or signing
key, and clear any superseded `orgObservedPins` rows (whereas a global
`observed` pin leaves `orgObservedPins` intact); conflicting `observed` pins are
refused. `WarmupFetch`, `VerifyHeld`, and `RejectHeld` model pre-verification
holding for peer warmup (#4527): with `HoldBeforeVerify = TRUE`, fetched
identities stay in volatile `held` state until signed state vouches for them and
`VerifyHeld` promotes them into `orgObservedPins`, while `RejectHeld` discards
unvouched or disproved entries without persisting them. `Admit` models direct
identity admission and new roster enrollment: it reads the pin and requires
`link` or `self` provenance. It does not model the separate existing-member
chain fallback, which reads these pins without promoting them.

The bounded configuration explores two domains, users, and fingerprints
(1,927,906 generated and 93,025 distinct states). It checks immutable verified
pins (and no `observed` overwrite by another `observed` pin), an injective
fingerprint mapping within each domain for both global pins
(`SigningFingerprintsHaveOneUser`) and organization-observed pins
(`OrgObservedFingerprintsHaveOneUser`), that published sessions match durable
pins, that provenance only rises on retained and verified rows
(`ProvenanceOnlyRises`), that every admitted user is pinned by a link or the
device's own keys (`AdmittedUsersAreLinked`), and that every persisted
organization-observed pin passed verification before storage
(`OrgObservedPinsAreVerified`). Disabling the reverse check
(`CheckReverseBinding = FALSE`) reproduces a login, reboot, and second login
that assigns one fingerprint to two users (control
`reboot-rebinds-durable-signing-identity`) and likewise lets two users share one
fingerprint in `orgObservedPins` (control
`org-observed-rebinds-signing-fingerprint`, violating
`OrgObservedFingerprintsHaveOneUser`). Disabling the compare
(`CheckPinCompare = FALSE`) lets a login presenting another key replace a user's
verified pin, violating `PinsNeverChange`, so that property no longer holds by
construction. Admitting on any pin (`CheckAdmissionProvenance = FALSE`, control
`admission-accepts-observed-pin`) admits a user the device only observed from
the server, violating `AdmittedUsersAreLinked`. Writing the candidate's
provenance over the stored one (`RaiseProvenanceOnly = FALSE`, control
`observed-lowers-linked-pin`) lets a later server answer demote a linked pin,
violating `ProvenanceOnlyRises`. Bypassing pre-verification holding
(`HoldBeforeVerify = FALSE`, control `unverified-warmup-pins-org-identity`) lets
peer warmup persist an unverified identity directly into `orgObservedPins`,
violating `OrgObservedPinsAreVerified`.
[`repo_security_tests.rs`](../../../../packages/core/crates/tearleads-sqlite/src/repo_security_tests.rs)
covers the same rules in the Rust repository layer. Different trust domains
remain independent.

This models transactional persistence as atomic for global
`trusted_user_identity_pins` and pre-verification holding into
`orgObservedPins` (without a separate multi-organization dimension). It does not
model cross-organization `organization_observed_identity_pins` isolation, which
is enforced separately in
[`org_identity_pins.rs`](../../../../packages/core/crates/tearleads-client/src/repos/identities/org_identity_pins.rs)
and
[`executor_org_trust.rs`](../../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_org_trust.rs),
nor SQL locking, cryptographic fingerprint validation, first-contact identity
authenticity, or disk integrity. Runtime tests cover concurrent adapters,
session recreation, incident reporting, and rejection before authentication
publication.

With `HoldBeforeVerify = TRUE`, `Login`, `Resolve`, and `VerifyHeld` are the
only actions that write durable pins (`WarmupFetch` stages candidates in
volatile `held` state and writes `orgObservedPins` only when `HoldBeforeVerify`
is disabled in its negative control). Registration and backup restore also write
pins and are not modeled; each is held to the same rule in code instead.
Registration pins only after the server confirms the new user, so it behaves
like a confirmed login, and restore refuses a backup that binds a pinned key to
another user. Their tests cover both.
