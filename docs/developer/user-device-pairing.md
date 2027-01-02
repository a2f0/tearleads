# Public-Key Device Pairing And Cold Recovery

Everyday additional installs enroll without ever entering or storing the 24-word
recovery phrase. A new device generates its own random ML-DSA-87 and ML-KEM-1024
keys locally, registers a short-lived public-key rendezvous on the API, and is
approved by an already-signed-in device (which may itself be seedless).

![Public-key device pairing in three lanes: the new device opens a rendezvous with self-signed public keys and a sealed descriptor, shares a QR/token commitment and 8-character SAS out of band, the approving device verifies and commits PUT /auth/device-state plus POST .../complete with an HMAC approval tag, and the new device polls /status, signs in with its device key, verifies the chain, and adopts a seedless identity.](../diagrams/device-pairing.svg)

For the signed device-chain format, key epochs, and revocation rules, see
[user-device-state.md](user-device-state.md). For sealed platform/OS labels, see
[user-device-descriptors.md](user-device-descriptors.md).

## Pairing rendezvous API

Five routes under `/auth/device-pairing`
([`routes/auth/devicePairing.ts`](../../packages/api/src/routes/auth/devicePairing.ts),
[`operation/devicePairing.ts`](../../packages/validators/src/operation/devicePairing.ts))
coordinate a single-use rendezvous backed by `KeyValueStore`
([`services/auth/devicePairing.ts`](../../packages/api/src/services/auth/devicePairing.ts)):

| Route | Auth | Role |
| --- | --- | --- |
| `POST /auth/device-pairing` | None (IP/bucket rate-limited: 30 req / 60 s) | Verify the new device's self-signature over `deviceId`, `signingPublicKey`, and `encapsulationPublicKey`; store a pending record (300 s TTL, including any optional AES-GCM sealed descriptor) and return `pairingId` + secret `statusToken`. |
| `GET /auth/device-pairing/{pairingId}` | Session | Fetch the pending device's public keys, self-signature, and sealed descriptor for an approving device. |
| `POST /auth/device-pairing/{pairingId}/complete` | Session | Verify the caller matches `userId` (403), the pending pairing exists (404), the submitted root public keys match the account (400), and the committed `headStateHash` names the paired device with matching key fingerprints (409); atomically consume the pending record and store the root public keys, `headStateHash`, and HMAC `approvalTag` until the original expiry (and at least 60 s). |
| `GET /auth/device-pairing/{pairingId}/status` | `X-Pairing-Status-Token` | Poll whether the rendezvous is `pending` or `completed` (returning root public keys, `headStateHash`, and `approvalTag`). |
| `DELETE /auth/device-pairing/{pairingId}` | `X-Pairing-Status-Token` | Cancel or clean up the rendezvous immediately. |

The server stores only `SHA-256(statusToken)` (`statusTokenHash`) and validates
`X-Pairing-Status-Token` against it on status polls and cancellations. The
out-of-band pairing token carries the pairing id, a pairing nonce (which also
derives the AES-256-GCM key sealing the device's
[descriptor](user-device-descriptors.md)), and a commitment to the new device's
public keys. Both devices display an 8-character SAS derived from the pairing
inputs so the user confirms the approving device received the untampered keys;
the approver's `approvalTag` proves back to the new device that the approver
knew the out-of-band pairing nonce when binding the root identity.

## Functions

A host asks the engine with the functions of
`@tearleads/client-sdk/engine-workflows`
([`enginePairingAndDevices.ts`](../../packages/client-sdk/src/engine-workflows/auth/enginePairingAndDevices.ts),
[`engineDevicesAndTwoFactor.ts`](../../packages/client-sdk/src/engine-workflows/auth/engineDevicesAndTwoFactor.ts)):

- **Initiator (new device):** `startEngineDevicePairing` generates random device
  keys inside the engine, opens the rendezvous, and returns the QR/text token
  and 8-character SAS; `pollEngineDevicePairing` polls `/status` and verifies
  `approvalTag`; `finishEngineDevicePairing` authenticates with the new device
  key, verifies the user's device chain against the authenticated root public
  keys, unwraps every key epoch from the sealed user keyring, adopts a seedless
  device-backed identity, and commits the session; `cancelEngineDevicePairing`
  discards local keys and deletes the rendezvous.
- **Approver (existing device):** `inspectEngineDevicePairing` parses the token,
  fetches `GET /auth/device-pairing/{pairingId}`, verifies the self-signature
  and out-of-band commitment, and opens the sealed descriptor;
  `approveEngineDevicePairing` commits the successor device state via
  `PUT /auth/device-state` (sealing the given label and the descriptor that the
  new device reported) and completes the rendezvous via
  `POST /auth/device-pairing/{pairingId}/complete`; a descriptor that the user
  corrected follows as a second `PUT /auth/device-state`.
- **Management:** `listEngineDevices`, `renameEngineDevice`,
  `updateEngineDeviceDescriptor` and `removeEngineDevice`.
- **Cold recovery:** `recoverEngineWithSeedPhrase` derives root keys transiently
  from the 24-word recovery phrase, unwraps prior key epochs via the root
  recovery key, signs a successor state adding a fresh device (and optionally
  removing prior devices), discards the root keys from memory, and opens a
  device-backed session. Both the finish of a pairing and a recovery pass
  `allowRecoveryReplacement: true` to
  [`save_user_device_enrollment`](../../packages/core/crates/tearleads-client/src/repos/devices/device_enrollments.rs)
  so a previously `removed` install can re-enroll under a new `deviceId` (as
  `pending` at `>=` the stored `chainVersion`, or `enrolled` at a strictly
  higher `chainVersion`).

## Pairing an install again

An install that was removed keeps the record of its old device until something
signed tells it of the removal. So a pairing checks that record twice
([`device_pairing_replace.rs`](../../packages/core/crates/tearleads-engine/src/auth/device_pairing_replace.rs)):

- **Before the rendezvous opens,** the engine asks `POST /auth/challenge` about
  the stored device's key. "Unknown fingerprint" lets the pairing start. If the
  server knows the key, the engine answers `device_still_registered`, and the
  app offers to sign in, or to pair with another account, which asks nothing.
  Any other answer starts no pairing. None of this is signed, so the record
  stays as it is.
- **At the finish,** the verified device chain decides. If it no longer lists
  the old device, the new one takes its place in one transaction. If it does,
  the install keeps its device, and the new one removes itself from the chain
  again. If that fails, it stays on the list without a session.

An install that is signed in pairs to switch accounts, so it is not asked about
its device.

## Two-way `Pair Device` tray app

[`PairDeviceTrayApp`](../../packages/app/src/tray-apps/pair-device/PairDeviceTrayApp.tsx)
supports pairing in both directions without moving the recovery phrase:

- **Pair another device:** available whenever an unlocked, authenticated
  identity is active (including seedless paired installs). Opens with the QR
  camera scanner active by default (requesting camera permission and falling
  back to the manual scan trigger if the camera is unavailable or denied), or
  accepts a pasted pairing code, displays the 8-character SAS and device
  descriptor for confirmation, and calls `inspectEngineDevicePairing` and
  `approveEngineDevicePairing`.
- **Pair this device:** shows a QR code and pairing code so another signed-in
  device can approve and sign this install in — whether the install is keyless,
  signed out, marked `removed`, or switching from another local identity (with
  best-effort rollback to the previous identity on failure in
  [`useDevicePairingAndRecoveryActions.ts`](../../packages/app/src/providers/identity/useDevicePairingAndRecoveryActions.ts)).

Starting, polling, cancelling, and inspecting a pairing run beside background
sync, so both directions work while a signed-in device is still downloading its
data. Approving and finishing one change the device chain, so each waits for the
requests in flight and then runs alone. See
[workflow policies](client-sdk/co-located-engine-worker.md#workflow-policies).

## Staying signed in

A paired or recovered install holds no root signing key, so it can never
register and signs in only with its device key (see
[Sign-in](user-device-state.md#sign-in)). The app keeps it signed in across a
reload or restart in two ways:

- **Stored session:** pairing and recovery sign in before they store the
  identity, and a session record is sealed under the keyring session that
  storing the identity creates, so
  [`usePersistCryptoSession`](../../packages/app/src/providers/crypto/usePersistCryptoSession.ts)
  writes the record once the identity is stored. A reload restores it without
  a sign-in. No key the reloaded client holds opened that session, and the
  install has no root key to sign with instead, so the SDK gives the restored
  session the device key of the install's stored enrollment
  ([`engineLiveSyncCredentials.ts`](../../packages/client-sdk/src/engine-workflows/engineLiveSyncCredentials.ts)):
  the API accepts an artifact from any active device of the session's user.
- **Device sign-in:** when a reload restores no session, the identity
  autopilot signs the install in with its device key
  ([`autoAuthentication.ts`](../../packages/app/src/identity/autoAuthentication.ts)),
  without registering and without waiting for system bootstrap, whose
  containers derive from the keys that sign-in yields. A session that names a
  user was signed out on purpose and stays signed out.

An install that holds the root key and whose database names the account does not
wait either: if it was closed before its first downloads arrived, it could not
finish bootstrap without that sign-in. An identity that is not known here waits,
because bootstrap makes a new account's folders before it registers.

A sign-in that fails leaves the install signed out with the reason and the way
out, not a sign-in in progress: pair it again or restore the recovery key, or log
in once more if the device was not removed.

Live sync gets no key at all, not even the root key of an install that has one,
while the install's own record of its device says `removed` or cannot be read
([`sync_stored_device.rs`](../../packages/core/crates/tearleads-runtime/src/sync/sync_stored_device.rs)).
If the page offers a key all the same, a removed install is signed out with that
reason at once. If the page already knows, it offers none, and the next request
signs the install out, because the API has ended its sessions. Nothing else does:
a paired install that signs out removes itself first, and is not to be told that
it was removed. An unreadable record is read again until it answers.

## Changing organizations and shares

The enrolled device signs every change to an organization or to who can open a
container: creating and deleting groups, their members and grants, sharing,
revoking a grant, and asking to leave. That includes an install that still holds
the root key, which signs these changes only where no device was ever enrolled.

The page names the device
([`engineOrgSigner.ts`](../../packages/client-sdk/src/engine-workflows/org/engineOrgSigner.ts))
and never holds its key. The engine loads the key from its own database
([`enrolled_signer.rs`](../../packages/core/crates/tearleads-engine/src/auth/enrolled_signer.rs)),
with the user's encryption keys that the device holds. Before it signs, it
compares the enrollment with its checkpoint of the user's device list, and reads
the list from the API if it has moved on. A device that is no longer in the list
signs nothing, and its stored keys are erased.

## Changing the user's devices

The engine picks who signs a change to the user's devices: a new name or
description, a removal, a new key epoch, or the approval of a pairing. It goes by
what the install has stored about its own device
([`sync_stored_device.rs`](../../packages/core/crates/tearleads-runtime/src/sync/sync_stored_device.rs)).
The page opens the root identity once via `openIdentity` and names it by
`rootSigningKeyFingerprint` if it holds one, and has no other say.

| Stored | Who signs |
| --- | --- |
| The device is enrolled | that device, or the root key where the [limits](user-device-state.md#limits) leave the change to it |
| Nothing, or a first enrollment that is not finished | the root key |
| The device was removed | nobody (`device_removed`) |
| An enrollment after a removal that is not finished | nobody (`enrollment_required`) |
| The record cannot be read | nobody (`device_unreadable`) |

The engine then reads the device list. An enrolled device has to be active on it,
and the root key signs nothing if the list has this install's device as removed.
That is how an install finds out about its removal: it then erases the keys of
the device and stops live sync. It does the same when it removes its own device,
also one whose enrollment never got an answer. The limits are compared with the
same list, before a change is sent, so the root key is never a second try after
the API has refused the device.

The same holds for the group keys that an install rotates after a removal, where
an enrolled device always signs. Live sync goes by the stored record alone.

An install remembers its removal until it is a device again. If the API refuses
the next enrollment, the record says once more that the device was removed, also
after an earlier try that got no answer. A refusal that is not about the device,
for example of a session that has ended, leaves that try unfinished, and the
next one goes on with its keys. Only a refused first enrollment leaves no
record. Restoring a backup does not touch the record. It is lost with the local
database: if the user logs out without keeping the local data, destroys the key
pair or resets the device.

An install that holds the root key and has no stored device record does not add
itself — whether it still remembers its account from its session or database, or
lost both its session and its database. That also includes one whose first
enrollment was refused, once its session has ended, and one whose initial
registration response was lost in flight (a retry sees the server's duplicate
key refusal). A sign-in sends nothing, and the page says that this device has no
keys for the account. It becomes a new device only when somebody chooses "Add
This Device" or enters the recovery phrase. A note that was written there
meanwhile waits until its author confirms the account's own folder.

This is a rule for the client. The API accepts a device list that the root key
signed from anyone who holds that key.

## Logging out

A paired or recovered install's log out always destroys its local data. Its
[log out dialog](../../packages/app/src/components/shared/LogoutConfirmationDialog.tsx)
offers no choice to keep local data: the device key the install signs in
with is stored in the local database, and what "keep local data" would keep is
the account's data under a session the device has just ended. The dialog says
that the log out removes that key, and the Identity Manager enforces the wipe
whatever the dialog sends. Afterwards the install is signed out and cannot
sign itself in; Login says to pair the device again or restore the recovery
key. Before wiping local data, the log out also attempts to revoke the device's
own entry from the account's device chain while it still holds its session and
device key (ending its server sessions and rotating the key epoch). If that
revocation cannot finish in time — for example while offline — the log out
falls back to a plain session logout and still wipes local data so the user is
never trapped signed in; the entry can then be removed from another signed-in
device's Devices list.

An install with the root key may keep its local data, and its Login button then
signs in as the same device. If the data is deleted, the device key goes too.
The page says so from the moment the session ends, and not only once the emptied
database is open again: the button is "Add This Device", and one press is enough.
After a reload the page has to read the database first and says Login until then.
A press in that short time sends nothing, and the next one adds the install.
