# User device chain

[`UserDeviceChain.tla`](./UserDeviceChain.tla) checks one user's
[device chain](../../../../docs/developer/user-device-state.md) as the API
stores it and as a client verifies it (#3503): who may sign a state, that a
version holds one state, that a removed device does not return, cannot open the
current key epoch, keeps no session, and has nothing it signs accepted, that
what it signed before its removal still verifies, that a client's checkpoint
never moves back, and that the root identity can always add a device.

| Model action or predicate | Production seam |
| --- | --- |
| `Genesis` / `Eligible` / `CheckSignerActive` / `RootSignsSuccessors` | [`getUserDeviceStateTransitionMismatch`](../../../../packages/crypto/src/keying/userDeviceState/userDeviceStateTransition.ts) accepts a genesis only from the root, and a successor from the root or a device the previous state held active |
| `CheckKeysNeverReturn` / `RemovedDevicesNeverReturn` | [`advanceUserDeviceChain`](../../../../packages/crypto/src/keying/userDeviceState/userDeviceChain.ts) refuses a device id or key the chain has held before; [`someDeviceSigningKey`](../../../../packages/api/src/workflows/auth/userDevices/store.ts) and [`lockSigningKeyClaims`](../../../../packages/api/src/workflows/auth/userDevices/store.ts) keep a signing key to one device |
| `Successor` / `CheckRemovalOpensEpoch` / `RemovedDevicesCannotOpenHead` | [`authorUserDeviceState`](../../../../packages/crypto/src/keying/userDeviceState/userDeviceStateAuthoring.ts) opens a new key epoch for a removal and wraps it to the devices that remain; `getUserDeviceStateTransitionMismatch` refuses a removal that keeps the epoch |
| `SendSigned` / `CheckExpectedVersion` / `StatesFormOneChain` | [`runCommitUserDeviceStateWorkflow`](../../../../packages/api/src/workflows/auth/userDevices/commit.ts) verifies a state against the head under [`lockUserDeviceChain`](../../../../packages/api/src/workflows/auth/userDevices/store.ts), so a successor of an earlier state is refused |
| `Store` / `CheckSweepSessions` / `SessionsBelongToActiveDevices` | [`commitUserDeviceState`](../../../../packages/api/src/services/auth/userDeviceState.ts) ends the sessions of the devices a state removes; [`sessionStandingRefusal`](../../../../packages/api/src/middleware/userActivity.ts) refuses one the sweep missed |
| `SignIn` / `StartSignIn` / `FinishSignIn` / `CheckSignInActive` / `CheckFinishSignInActive` | [`signInKeyOwner`](../../../../packages/api/src/services/auth/signInKey.ts) and [`verifyChallenge`](../../../../packages/api/src/services/auth/verifyChallenge.ts) require the signing device to remain active both when issuing a challenge and when completing verification |
| `WrapToUser` / `CheckUserWrapTargetsHead` / `RemovedDevicesCannotOpenNewUserWraps` | [`newest_key_of_in`](../../../../packages/core/crates/tearleads-engine/src/sync/documents/current_folder.rs) and [`register_chain_head_target`](../../../../packages/core/crates/tearleads-engine/src/admin/rotation/personal_org_rotation_trust.rs) wrap recipient envelopes and container KEKs to the user's active key epoch |
| `StartPairing` / `ApprovePairing` / `CheckPairingCommitment` / `PairedDevicesWereCommitted` | [`computeDevicePairingCommitment`](../../../../packages/crypto/src/keying/userDeviceState/devicePairing.ts), [`inspect_device_pairing`](../../../../packages/core/crates/tearleads-engine/src/auth/device_pairing_approver.rs), and [`approve_device_pairing`](../../../../packages/core/crates/tearleads-engine/src/auth/device_pairing_approver.rs) verify the out-of-band commitment before enrolling a paired device |
| `Submit` / `CheckSubmittedActive` / `CheckCitation` / `AcceptedArtifactsWereSignedByActiveDevices` | [`loadArtifactSignerPublicKey`](../../../../packages/api/src/workflows/signerPublicKey.ts) requires a submitted artifact's device to be active and to cite a state it was active in; [`loadStoredAccessEventSigner`](../../../../packages/api/src/workflows/signerPublicKey.ts) requires only the citation |
| `Read` / `CheckCheckpoint` / `CheckpointsNeverRegress` | [`assertUserDeviceChainExtendsCheckpoint`](../../../../packages/crypto/src/keying/userDeviceState/userDeviceChain.ts) refuses a served chain behind the stored checkpoint; [`verify_server_head_agreement`](../../../../packages/core/crates/tearleads-engine/src/auth/device_chain_pins.rs) and [`verify_chain_extends_checkpoint`](../../../../packages/core/crates/tearleads-engine/src/sync/trust/device_chain.rs) refuse any served head behind or forked from the stored checkpoint; [`sync_user_device_chain`](../../../../packages/core/crates/tearleads-engine/src/sync/trust/device_chain.rs) only accepts a stored starting chain whose head matches the checkpoint, so incremental reads still accept only a prefix at or past it |
| `RootCanAlwaysAddADevice` | [`enroll_user_device`](../../../../packages/core/crates/tearleads-engine/src/auth/device_enrollment.rs) adds an install's device with the root identity's signature |
| `MaxDeviceVersion` / `CheckDeviceHeadroom` / `RootHeadroomPreserved` | [`normalizeUnsignedUserDeviceState`](../../../../packages/crypto/src/keying/userDeviceState/userDeviceState.ts) and [`getUserDeviceStateTransitionMismatch`](../../../../packages/crypto/src/keying/userDeviceState/userDeviceStateTransition.ts) stop device-signed states at `MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION` below `MAX_USER_DEVICE_STATE_VERSION` so root recovery keeps reserved version headroom (#3619); lifetime-device and key-epoch headroom are enforced by the same functions and covered by unit, API, and SDK tests |

## What it models

The chain is a sequence of states. Each names its active devices, its key
epoch, its signer, and the version it was built on, which stands for the
previous state's hash. `wrapped` records which devices each key epoch was ever
wrapped to.

`Commit` is an author reading the head and the server storing its successor at
once. `Sign` and `SendSigned` split that in two, so another install's commit
can land in between: with `CheckExpectedVersion` the server refuses the stale
state, and without it two states claim one version. That is the concurrent
pair and revoke race.

`SignIn` and `Submit` are a device using its key at the API. A removal ends
the removed device's sessions (`CheckSweepSessions`), and its key neither
signs in (`CheckSignInActive`) nor signs an artifact (`CheckSubmittedActive`)
afterwards. `Submit` also requires the citation to name a state the device was
active in (`CheckCitation`). The accepted artifact stays in the state while
the chain grows, so the invariant also says that what a device signed before
its removal keeps verifying.

`Read` is a client being served a prefix of the chain by a server that may be
behind or dishonest. The client keeps the longest prefix it has verified.
Whether it verifies that prefix from genesis or from a chain it stored at its
checkpoint is below the model: either way it accepts only a prefix at or past
the checkpoint.

## Boundaries

- Signatures, hashes, and key wrapping are abstracted to who signed, which
  version a state was built on, and which devices an epoch was wrapped to.
  This is not a cryptographic proof.
- The model has one user, one in-flight signed state, one remembered
  artifact, and one client. Its registered bounds are two devices, three
  device-signable versions, and four versions total, keeping multi-step
  device-signed sequences (such as pairing followed by revocation) plus a
  root-only headroom version.
- A client cannot tell when a device signed: an artifact that cites a state
  the device was active in verifies after the device's removal. Refusing a
  removed device's new artifacts is the API's `CheckSubmittedActive`, and the
  model does not claim it of a client.
- The root signing key is kept off paired everyday devices (`seedless`
  installs). The model's `Root` represents the recovery phrase wherever it is
  entered for cold recovery.
- Sealed keyrings and reading earlier key epochs are not modeled.
- `RemovedDevicesCannotOpenNewUserWraps` is about wraps made after the removal.
  A folder shared directly with the user keeps the wrap it had, which the
  removed device can open, until somebody gives the folder a new key;
  [DirectGrantKeyCurrency](../../container-keying/DirectGrantKeyCurrency.md) models
  who does.
- `StartSignIn` and `FinishSignIn` model a sign-in challenge that overlaps a
  concurrent device removal; `WrapToUser` models user-targeted key wraps;
  `StartPairing` and `ApprovePairing` model out-of-band public-key pairing
  commitment checks (#3580); `MaxDeviceVersion` and `CheckDeviceHeadroom` model
  root-only reserved version headroom below `MaxVersion` so compromised devices
  cannot exhaust the chain version cap (#3619) (lifetime-device and key-epoch
  headroom are not modeled as separate TLA+ counters).
