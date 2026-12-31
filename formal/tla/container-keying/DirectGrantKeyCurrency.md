# Direct grant key currency

[`DirectGrantKeyCurrency.tla`](./DirectGrantKeyCurrency.tla) models what happens
to a folder that is shared directly with a user after that user removes a device
([#4262](https://github.com/a2f0/tearleads/issues/4262)).

A removal gives the user a new key, and the removed device keeps the earlier
ones. Groups follow: an administrator's device gives each of the user's groups a
new key, and with it every folder that the group can open. A folder shared with
the user by name keeps its key, wrapped for the user's old one, until an
administrator's device or something else replaces it. Until then the removed
device can open the keys of documents that are written there afterwards, if it
gets hold of the ciphertext. The API ends its sessions, so that takes a server
that gives the data away. The scenario
[`deviceRemovalDirectShare`](../../../packages/bob-and-alice/src/scenarios/devices/deviceRemovalDirectShare.test.ts)
shows with real keys that this ends.

The model has a folder `top`, shared directly with the user, and a folder `leaf`
in it. The device `capable` may write in both, so it can give `top` a new key.
It stands for an administrator, for another writer, and for a device that the
user still has, if the user may write there. The device `limited` was granted
only `leaf`.

| Model action or predicate | Production seam |
| --- | --- |
| `RemoveDevice` | [`commitUserDeviceState`](../../../packages/api/src/services/auth/userDeviceState.ts); it cannot carry new folder keys, because the user may only read the folder |
| `Hear` | [`sync_user_device_chain`](../../../packages/core/crates/tearleads-engine/src/sync/trust/device_chain.rs) verifies the user's devices; the API already names the newest key in the organization's directory ([`runStampMemberKeyEpochChangeWorkflow`](../../../packages/api/src/workflows/organizations/memberKeyEpochChange.ts)). A writer brings it about itself: [`people_to_read`](../../../packages/core/crates/tearleads-engine/src/sync/trust/people_with_newer_keys.rs) has it read the devices of the folder's people before a write, unless [`AskedPeople`](../../../packages/core/crates/tearleads-engine/src/sync/trust/asked_people.rs) says that it did so lately |
| `RekeyTop` | [`build_container_rekey_plan`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/plan_rekey.rs), which wraps for the current key of each person ([`refresh_user_device_heads`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/plan_kek_rotate.rs)); [`assertUserRecipientKeysCurrent`](../../../packages/api/src/workflows/containers/mutations/shared/containerKek.ts) refuses an earlier one |
| `RekeyBeforeWrite` / `OwesRekey` | [`folder_keys_owed_to_people`](../../../packages/core/crates/tearleads-engine/src/sync/trust/people_with_newer_keys.rs) finds the folders on the path of a write that name an older key of a person than this device has verified, and that its user may change. [`StaleLevels`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/stale_levels.rs), which refuses a write, still compares groups and parent folders only |
| `LookAtDirectGrants` | [`renew_directly_shared_folders`](../../../packages/core/crates/tearleads-engine/src/admin/rotation/shared_org_rotation_direct.rs), which reads the folders that the organization's directory lists for a user with a new key. The directory is not signed, so the model assumes that it names the folder |
| `RekeyRefused` | [`DirectFolder`](../../../packages/core/crates/tearleads-engine/src/admin/rotation/shared_org_rotation_direct.rs), such as for a reader whom nothing signed vouches for. The folder keeps its key, and a later look tries again. Before a write it is [`go_on_after`](../../../packages/core/crates/tearleads-engine/src/sync/steps/repair/step_repair_people.rs), which goes on with the write and remembers for which key of the person it failed |
| `RepairLeaf` / `LeafCurrent` | [`for_wrapping`](../../../packages/core/crates/tearleads-engine/src/sync/folders/folder_key_currency.rs) and [`assertContainerKekParentEdgesCurrent`](../../../packages/api/src/access/shared/internal/containerKekTargets.ts), as in [InaccessibleIntermediateRepair](./InaccessibleIntermediateRepair.md) |
| `HonestReadsAvailable` | [`loadUserRecipientKeysForContainerKek`](../../../packages/api/src/workflows/containers/writerProjection/kek.ts) accepts a wrap for a key that the user had earlier |
| `FetchCitedDevicesMissing` / `RefuseMissingCitedFetch` / `AcceptMissingCitedFetch` / `RefuseMissingCitedDevices` / `MissingCitedDevicesRecordIncident` / `NoUnvouchedPinOnMissingDevices` | [`PeerChainWarmupStep`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_peer_warmup.rs), [`check_named_devices`](../../../packages/core/crates/tearleads-engine/src/sync/trust/vouched_users.rs), and [`record_refusal`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_peer_warmup_pins.rs) refuse HTTP 404 or empty device chains for cited device state hashes, recording a security incident instead of calling [`HeldPeople.store_vouched`](../../../packages/core/crates/tearleads-engine/src/sync/trust/held_people.rs) |

## The rule for groups does not carry over

A writer gives a folder a new key before writing there if a *group's* key has
moved on. That is safe because the change of the group carries the new folder
keys that writers further down depend on. A device removal carries nothing.
`WaitForRekey` is the same rule applied to people, and it bricks `limited`: it
cannot give `top` a new key, and nobody else has to.

So the new key is something a device does if it can, and never a condition:

- A device that may write in the folder asks its people for their devices before
  it writes there. The model lets `Hear` come at any time or never, because the
  question can fail, and one write asks for two seconds at most. The write goes
  on then. An answer also counts for the next writes, as the
  [request budget](../../../docs/sync/request-budgets/questions-before-a-write.md)
  says.
- A device that has heard of the removal and may write in the folder gives it a
  new key first, and then writes.
- If that is refused, it writes under the old key. It tries again once the person
  has a newer key or the app was restarted, or with the next write if the answer
  says nothing about the key. A hint that the server makes up or withholds changes
  nothing else.
- The server may have taken the key although its answer was lost. The device then
  reads the folder again before it writes, and a failure of that read is one of
  the server, not of another device.
- It does not try if a reader of a folder further down the path cannot be
  verified. The new key leaves that folder outdated, so it needs one too, and
  without it the device could not write there any more.
- A device that may not write in the folder writes below it as before.
- An administrator's device looks at direct grants as well as at groups. That
  ends the exposure in folders where only devices like `limited` write.

Sharing the folder with the same person again is the exception, and the model
does not have it. The share names their newest key, which hides that the
folder's key is wrapped for an older one. So the new key comes first there
([`folder_for_share`](../../../packages/core/crates/tearleads-engine/src/sync/folders/folder_key_share.rs)),
and without it only less access is granted, if the person's devices could be read.
Nobody is stuck by that: a refused share leaves the folder as it was, and writes
go on.

## Properties

`LimitedNeverStuck` and `CapableNeverStuck` are the
[no-bricked-device](./NoBrickedDevice.md) half. Each assumes only that the
device's own steps are fair. `HonestReadsAvailable` says that nobody is refused
a read because of an outdated wrap.

`NoAvoidableExposure` says what is gained: whatever a removed device can open was
written by a device that had not heard of the removal, or that could not give
the folder a new key. If a device had not heard, its question failed, or it had
asked before the removal and counted on that. `KeyLookEndsExposure` depends on
another device, the administrator's. It bounds how long the exposure lasts, and
nobody waits for it. It does not hold for a user whom no administrator's device
can vouch for. `MissingCitedDevicesRecordIncident` and
`NoUnvouchedPinOnMissingDevices` check that HTTP 404 or an empty device chain
for a cited `userDeviceStateHash` records a security incident and never persists
an unvouched pin (#4527).

The [configuration](./DirectGrantKeyCurrency.cfg) allows three removals and
explores 8,176 generated and 1,638 distinct states.

## Negative controls

Each control flips one constant in
[`protocolDirectGrantKeyCurrencyNegativeControls.ts`](../../../scripts/protocol/negative-controls/protocolDirectGrantKeyCurrencyNegativeControls.ts).
The first two are the state from before
[#4262](https://github.com/a2f0/tearleads/issues/4262):

- `RekeyBeforeWrite = FALSE` violates `NoAvoidableExposure`.
- `LookAtDirectGrants = FALSE` violates `KeyLookEndsExposure`.
- `WaitForRekey = TRUE` violates `LimitedNeverStuck`.
- `HoldWriteAfterRefusal = TRUE` violates `CapableNeverStuck`.
- `RefuseStaleReads = TRUE` violates `HonestReadsAvailable`.
- `RefuseMissingCitedDevices = FALSE` violates
  `MissingCitedDevicesRecordIncident` (control
  `direct-grant-missing-devices-suppresses-incident`) and
  `NoUnvouchedPinOnMissingDevices` (control
  `direct-grant-missing-devices-pins-unvouched`).

## Boundary

The model abstracts signatures, ciphertext and policies. It has one user with a
direct grant and one granted folder below it. The new key of `top` must also
carry the folders between it and any granted folder further down, which
[InaccessibleIntermediateRepair](./InaccessibleIntermediateRepair.md) covers. It
assumes that `capable` hears of the newest key before the API takes the new
folder key, so a removal that lands in between costs another attempt; an
implementation has to bound those and then write. Content written before the
removal is not protected by any of this.
