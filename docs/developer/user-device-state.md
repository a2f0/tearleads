# User Device State

A user's signed device state separates the identity a peer pins from the keys a
device uses. It is the format behind
[#3503](https://github.com/a2f0/tearleads/issues/3503): single-device
revocation, pairing by public key, and per-device signers.

## The idea in brief

Every device of a user acts with its own random device keys rather than sharing
one pair derived from the 24-word recovery phrase. Losing one device means its
keys can be revoked without changing the user's pinned identity for peers.

Each user has three kinds of key:

- A **root identity**, derived from the recovery phrase. Peers pin it, and it
  never changes. Everyday paired installs stay seedless and hold only its
  public keys.
- **Device keys**, random and unique to each install. They never leave it.
- A **user encryption key**, shared by the user's devices, that changes
  whenever a device is removed.

A signed, append-only **device chain** says which device keys act for the
root identity and which user encryption key is current. Anyone can check the
chain against the root identity they already pinned.

![The recovery phrase derives a root signing key and a root recovery key. Each device has its own random signing and encapsulation keys. One random secret per key epoch derives the user encryption key, the keyring seal key, the device-label key, and the device-descriptor key, and is wrapped to every active device and to the root recovery key.](../diagrams/user-device-keys.svg)

## Status

All stages of [#3503](https://github.com/a2f0/tearleads/issues/3503) and
[#3580](https://github.com/a2f0/tearleads/issues/3580) have shipped:

- Registration commits the genesis state atomically, and every install signs in
  and signs access events, write headers, policy states, leave requests, and
  replacement authorizations with its enrolled device key.
- User-targeted wraps (principal member envelopes and direct-user container KEK
  wraps) target the recipient's active user encryption key epoch rather than
  their root recovery key.
- Public-key pairing enrolls additional installs as **seedless** devices (no
  recovery phrase or root private keys on disk) via a short-lived rendezvous
  with out-of-band QR/token commitment and 8-character SAS verification.
- Removing a device ends its sessions, advances the user encryption key epoch,
  and rotates personal organization `Admins`/`Members` keys immediately, or
  [as soon as it can](client-sdk/runtime-behavior.md#key-rotation-after-a-removed-device).
  Administrators' installs rotate stale shared groups, `Admins -> custom ->
  Members`, after a [daily look](client-sdk/runtime-behavior.md#shared-organizations).
- Verified peer device-chain checkpoints, and the chain each pins, persist in
  SQLite (`user_device_chain_checkpoints`) with a bounded in-memory LRU cache
  and head-version-keyed negative cache: rollbacks and equivocations are caught
  across restarts and evictions, and a later session verifies only new links.

| Stage | State |
| --- | --- |
| Signed format, verifier, pairing crypto, and authoring in [`packages/crypto`](../../packages/crypto/src/keying/userDeviceState/) | Shipped |
| API stores and serves chains, pairing rendezvous, and commits genesis on registration (see [API](#api)) | Shipped |
| The SDK enrolls installs, supports seedless paired devices, and signs in with device keys (see [Enrollment](#enrollment) and [Sign-in](#sign-in)) | Shipped |
| Device-signed access events, write headers, policy states, leave requests, and replacement authorizations (see [Device signers](#device-signers)) | Shipped |
| Wraps targeting the recipient's active user encryption key epoch | Shipped |
| Public-key pairing rendezvous, `pair-device` tray app, Devices UI, and device removal (see [Managing devices](#managing-devices)) | Shipped |
| Automatic admin-side shared-group rotation after member device removal, found by a [daily look](client-sdk/runtime-behavior.md#shared-organizations) | Shipped |
| Persisted peer device-chain checkpoints and verified chains, bounded LRU cache, and negative cache | Shipped |
| Protocol model ([`UserDeviceChain`](../../formal/tla/local-trust/identity/UserDeviceChain.md)) and multi-device scenarios in [`packages/bob-and-alice`](../../packages/bob-and-alice/) | Shipped |

## Two tiers of keys

The **root identity** is the pair the 24-word recovery phrase derives
([`identitySeedPhrase.ts`](../../packages/crypto/src/identity/identitySeedPhrase.ts)):

- `rootSigningKey` (ML-DSA-87) signs a chain's genesis and may sign any later
  state. It is what identity links, pins, and `identityBundleFingerprint`
  commit to, so adding or removing a device changes none of them.
- `rootRecoveryKey` (ML-KEM-1024) is a wrap target only. Every state wraps the
  current key epoch to it, so the phrase alone recovers the vault when no
  device is left.

**Device keys** are random
([`userDeviceKeys.ts`](../../packages/crypto/src/identity/userDeviceKeys.ts)):
a device id, an ML-DSA-87 signing pair, and an ML-KEM-1024 encapsulation pair.
They are generated on the device, never leave it, and cannot be recovered, only
replaced.

The **user encryption key** is the one ML-KEM-1024 key that container and group
wraps target for a user, so a wrap never fans out per device. It belongs to a
**key epoch**. An epoch is one random 32-byte secret; HKDF-SHA-256 derives the
encryption key pair, the key that seals the keyring of earlier epochs, the
device-label key, and the device-descriptor key from it
([`userKeyEpoch.ts`](../../packages/crypto/src/keying/userDeviceState/userKeyEpoch.ts)).
A device that unwraps the secret holds all four.

## The signed state

[`UnsignedUserDeviceState`](../../packages/crypto/src/keying/userDeviceState/userDeviceStateTypes.ts)
is canonical JSON under the keying encoder. Its hash
(`tearleads.keying.user-device-state`) covers every field and not the signature;
the signer signs the same fields under
`tearleads.keying.user-device-state-signing`.

| Field | Meaning |
| --- | --- |
| `suite` | `tearleads.user-device-state.ml-dsa87-ml-kem1024.v1` |
| `userId`, `version`, `prevStateHash` | The chain position; `prevStateHash` is null exactly at version 1 |
| `keyEpoch` | Starts at 1 and never exceeds `version` |
| `rootSigningKeyFingerprint`, `rootRecoveryKeyFingerprint` | The root identity, constant along a chain |
| `userEncryptionKeyFingerprint` | The epoch's user encryption key |
| `devices` | Every active device, by id: both key fingerprints, `addedAt`, a sealed label or null, and a sealed descriptor or null |
| `keyEnvelopesHash` | Commits the epoch's envelopes |
| `sealedUserKeyringHash` | Commits the keyring; null exactly at key epoch 1 |
| `signedAt` | Canonical signing time |
| `signerKind`, `signerDeviceId`, `signerKeyFingerprint` | `root` with a null device, or `device` with its id |

Every key a state names is distinct: no two devices share a key, and no device
holds the root's, the recovery key, or the user encryption key.

A state names keys by fingerprint. Public keys travel beside it in a
[`UserDeviceStateLink`](../../packages/crypto/src/keying/userDeviceState/userDeviceStateTypes.ts),
which carries exactly what the state introduces: the keys of the devices it
adds, and the user encryption public key when it opens a key epoch. A verifier
refuses a link that omits one of these or repeats a key the chain already holds.
It also refuses an ML-KEM key that encapsulation would reject, since a signed
fingerprint says which key a device published, not that the key is usable.

Two more artifacts ride in a
[`UserDeviceStateBundle`](../../packages/crypto/src/keying/userDeviceState/userDeviceStateTypes.ts).
Only the user's own devices and the server need them:

- **Key envelopes** wrap the epoch secret to each active device and to the
  recovery key, one envelope each and none besides. A recipient that unwraps
  one checks that the secret derives the key the state names; the envelope
  itself carries no associated data.
- The **sealed user keyring** holds every earlier epoch's secret, oldest first,
  under AES-256-GCM keyed from the current epoch. Like the
  [container KEK keyring](../keying-design/container-keks.md) it is fixed
  width, so its length for a key epoch is an equality. A newly paired device
  opens it and reads the whole retained history without any container or group
  changing.

## A chain, state by state

![Three signed states in a chain. Version 1 is genesis, signed by the root identity, with one device and key epoch 1. Version 2 is a pairing signed by that device, adding a second device under the same key epoch. Version 3 removes the second device and opens key epoch 2, with a keyring sealing epoch 1. Each state names the hash of the one before it.](../diagrams/user-device-chain.svg)

An active device signs a pairing successor state directly without holding the
recovery phrase. Pairing changes no container or group: the new device gets one
envelope for the current key epoch and reads earlier epochs from the keyring.
Revocation replaces the user encryption key, so nothing wrapped to the user
afterwards reaches the removed device.

## Transition rules

[`getUserDeviceStateTransitionMismatch`](../../packages/crypto/src/keying/userDeviceState/userDeviceStateTransition.ts),
which the [Rust core](../../packages/core/crates/tearleads-core/src/keying/device/transition.rs)
answers, is the one pure function that decides whether a state may follow a chain:

- Genesis is version 1 and only the root identity signs it.
- A successor extends the head by one version and names its hash, for the same
  user and root identity.
- The root identity may sign any successor, including one that leaves no
  device. Otherwise the signer is a device the head holds active. A device
  cannot sign the state that adds it.
- A device's keys and `addedAt` never change. A device a state adds is stamped
  with that state's `signedAt`. A removed device id or key never returns, and
  a chain holds a bounded number of devices over its lifetime.
- Device-signed states stop below the lifetime version, device, and key-epoch
  caps so headroom remains exclusively for root-signed recovery
  ([#3619](https://github.com/a2f0/tearleads/issues/3619)).
- Removing a device opens a new key epoch, whoever signs. The key epoch
  otherwise stays, or advances by one. A new epoch's key is one the chain has
  never used.

Two consequences follow from the rules as written.

A device that is stolen can remove the honest devices first. The root identity
can always sign the next state, so the recovery phrase ends that race: entering
it on a clean install removes the stolen device, adds a new one, and opens a
new key epoch. Because paired installs stay seedless, a stolen everyday device
never holds the recovery phrase.

Rotating the user encryption key stops a removed device from unwrapping
anything wrapped afterwards. Personal organization `Admins`/`Members` keys
rotate immediately on removal (with durable pending retry). Stale shared groups,
and folders shared by name, get new keys within about a day, once an
administrator's install looks, so removed devices lose subsequent KEK epochs.

## Verifying a chain

[`advanceUserDeviceChain`](../../packages/crypto/src/keying/userDeviceState/userDeviceChain.ts)
verifies one link against the pinned root identity and the chain verified so
far, in this order: shape, root identity, transition rules, key material, then
the signature under the root key or the predecessor's device key.
`verifyUserDeviceChain` folds links from genesis or from saved progress, and
[`verifyUserDeviceStateBundle`](../../packages/crypto/src/keying/userDeviceState/userDeviceStateBundle.ts)
also checks the envelopes and keyring a state signs. The [Rust core](../../packages/core/crates/tearleads-core/src/keying/device/chain.rs)
reads the links and names their signatures, which the fold [verifies together](../../packages/crypto/src/signing/verifiedHistorySignature.ts),
at most 32 per call, and refuses exactly as link-by-link verification does.

The result is a
[`UserDeviceChainProgress`](../../packages/crypto/src/keying/userDeviceState/userDeviceStateTypes.ts):
the head, each version's state hash, every device the chain has held with the
versions it was active for, and every key epoch's public key. It holds strings
and numbers only, so it can be persisted; whoever restores one vouches for it.

[`assertUserDeviceChainExtendsCheckpoint`](../../packages/crypto/src/keying/userDeviceState/userDeviceChain.ts)
compares a verified chain with the `(userId, version, stateHash)` a device last
accepted. An older head is `rollback`; a different state at the remembered
version is `equivocation`.

[`resolveUserDeviceSigner`](../../packages/crypto/src/keying/userDeviceState/userDeviceChain.ts)
answers the question a signature that cites a state hash raises: was this device
active in that state of the verified chain? A device removed later still
resolves for the states that held it, so history it signed stays verifiable. It
no longer resolves for later states. Refusing a *new* submission from a removed
device is the acceptor's job, because a removed device can still cite an old
state.

[`recoverUserKeyEpochSecrets`](../../packages/crypto/src/keying/userDeviceState/userDeviceStateBundle.ts)
is how one of the user's devices, or the recovery key, reads a verified bundle:
it unwraps the current epoch, opens the keyring, and proves each recovered
secret is the one the chain records for its epoch. No verifier can see inside a
keyring, so this is where a keyring that another device sealed wrongly is
refused.

## Authoring

[`authorUserDeviceState`](../../packages/crypto/src/keying/userDeviceState/userDeviceStateAuthoring.ts)
builds the next state from the devices to add and remove and from every key
epoch's secret, the last being the new state's. Appending a fresh secret rotates
the epoch. It checks the secrets against the chain's epochs, re-wraps the
current epoch to every active device and the recovery key, seals the keyring,
signs, and returns only a bundle the verifier accepts, so a refused request
throws locally.

Labels and [descriptors](user-device-descriptors.md) are the parts of a device
entry any active device may rewrite; the verifier holds only a kept entry's keys
and `addedAt`. A rotation re-seals each kept label and descriptor under the new
epoch; one that does not open is dropped to null, so a device that defaces them
cannot stop the rotation that removes it.

## API

Three device-chain routes, all behind a session
([`routes/auth/userDeviceState.ts`](../../packages/api/src/routes/auth/userDeviceState.ts)),
paired with the five public-key pairing rendezvous routes in
[user-device-pairing.md](user-device-pairing.md#pairing-rendezvous-api):

- `PUT /auth/device-state` appends one state to the caller's own chain. The
  session says whose chain it is; the state's signature, verified against the
  user's registered keys as the root identity and against the stored chain, is
  what authorizes the change. A state that does not extend the head is 409,
  one its signer may not make (including a device-signed state inside the
  root-reserved headroom) is 403, rapid commits are rate-limited with 429
  (with atomic fixed-window buckets isolated per device session and separately
  for root-session root-signed recovery so a compromised device cannot starve
  either an honest device revoking it or root recovery), anything else invalid
  is 400, and the stored head sent again succeeds without change, so a lost
  response is retried safely.
- `GET /auth/device-states/{userId}` serves any signed-in user a page of
  links, oldest first, and the head. `afterVersion` resumes after a version the
  reader already verified. A user with no chain has an empty page and a null
  head.
- `GET /auth/device-state/keys` serves the caller the head's key envelopes and
  sealed keyring.

Commits to one user's chain are serialized by a transaction-scoped advisory
lock. A signing key names one root identity or one device of one user:
registration and commits each take a second advisory lock per signing key
fingerprint they claim, in sorted order, before reading the other table, since
no constraint spans `users` and `user_devices`. A commit loads the chain as a
view for extending it: every state hash and device fingerprint, but public
keys of active devices only.

`user_device_states` holds one row per state, with the signed state verbatim;
only the head row keeps envelopes and a keyring, which move forward on each
commit. `user_devices` projects every device a chain has held and the
versions it was active for. A device signing key is unique across all users,
since sign-in will look a device up by it.

## Sign-in

`POST /auth/challenge` and `POST /auth/verify` accept the fingerprint of either
kind of signing key: the identity's root key, or the key of a device the chain
holds active. A removed device's key is unknown to both.

A session belongs to the device whose key opened it. One that the root key
opened belongs to the device it enrolls: the registration's, if it answers the
challenge that the registration returned, or else the first that it adds itself
and that did not ask to be paired. Once a state that removes a device is stored,
the device's sessions end, and so does every other session that names no device,
except the one that sent the state. A sign-in in flight during the removal is
rechecked after its session is stored. The periodic check for suspension also
refuses a session whose device the chain no longer holds, so one that the sweep
missed ends within one activity interval. Every session records the user's root
signing fingerprint and may submit the same: see [signers](#device-signers).

For sign-in and registration, a root-key install opens its root identity once
via `EngineIdentityService/OpenIdentity` and names `rootSigningKeyFingerprint`;
the engine picks the key by the stored device
([`commands_remote_auth_key.rs`](../../packages/core/crates/tearleads-runtime/src/auth/commands_remote_auth_key.rs)):
the device key once `enrolled`. The root key serves only a registration
challenge, an unfinished `pending` enrollment, a `signInOnly` session, or when
[asked](user-device-pairing.md#changing-the-users-devices) (`addDevice`), never
an unreadable record. It refuses with `device_removed`, `device_unknown` (no
device record, even if both session and database were lost), or
`device_unregistered` (unsigned API refusal). After an unanswered enrollment it
signs in again with the device key; a removed device ends the session; any other
failure keeps the root session, which ends when any device goes. See
[renewal](user-device-pairing.md#staying-signed-in).

## Device signers

![Access events, write headers, principal policy states, leave requests, and replacement authorizations carry a signer device name covered by the signature. A name of the form device:id:stateHash resolves the signer from the user's device chain verified from the pinned root identity; any other name ("root" or signing-key:fingerprint) resolves to the root signing key. The API requires newly submitted artifacts' devices to be active now; stored artifacts need only the citation, while clients enforce requireActiveAtHead on leave requests.](../diagrams/device-signers.svg)

An access event's `signerDeviceId` and a write header's `writerDeviceId` are
names the signer chooses and the signature covers. A device names itself and
the chain state it signed under there, as `device:<deviceId>:<stateHash>`
([`artifact_signer.rs`](../../packages/core/crates/tearleads-core/src/canonical/artifact_signer.rs)).
Any other name means the user's root signing key (used only when no device
signer is loaded, such as before enrollment completes or in a restored root
session). The name only says which key to look for: the
signature must still verify under that key, so a root key that names a device
and a device key under a free name both fail.

The API resolves an access event's signer in
[`signerPublicKey.ts`](../../packages/api/src/workflows/signerPublicKey.ts)
(`loadArtifactSignerPublicKey`): the user's root key, or the key of one of
their devices. What it asks of a device depends on the artifact:

| Artifact | Device active now | Citation holds |
| --- | --- | --- |
| Submitted now | Required | Required |
| Stored earlier | Not required | Required |

A citation holds when it names that device and a state of the same user's
chain in which the device was active: added at or before it and not yet
removed. So what a device signed before its removal still verifies, and
nothing it signs afterwards is accepted.

A request's artifacts may be signed by the root key or by any active device
of the session's user, whichever key opened the session. A signature
authenticates its artifact, and the session only has to be the signer's. This
keeps a session the app restored without signing in again working, since such
a session cannot know which key opened it. A request that carries several
artifacts verified under one key, such as a sync's write headers or a blob
bind's event and header, must name one key for all of them
([`loadRequestSignerPublicKey`](../../packages/api/src/workflows/signerPublicKey.ts)).
A document update's stored author is the key its write header was verified
under.

[`loadSignerPublicKey`](../../packages/api/src/workflows/signerPublicKey.ts)
resolves the root key only; live policy states, leave requests, and replacement
authorizations resolve active device signers through
`loadArtifactSignerPublicKey`.

The engine resolves a signer the same way when it verifies an access event or a
write header
([`device_chain.rs`](../../packages/core/crates/tearleads-engine/src/sync/trust/device_chain.rs)).
For a device name it reads the signer's chain from
`GET /auth/device-states/{userId}`, verifies it from the root identity it
already trusts for that user, and takes the cited device's key if the device
was active in the cited state
([`device_keys.rs`](../../packages/core/crates/tearleads-engine/src/sync/trust/device_keys.rs)).
Verified chains are held in a bounded in-memory LRU cache (with a
head-version-keyed, TTL-bounded negative cache for unknown citations) and
extended when a citation names a state not yet held. Durable SQLite
checkpoints (`user_device_chain_checkpoints`, device-local and excluded from
backup export/restore;
[`device_chain_checkpoints.rs`](../../packages/core/crates/tearleads-client/src/repos/devices/device_chain_checkpoints.rs))
are keyed by the full root identity (`identityTrustDomain`, `userId`,
`rootSigningKeyFingerprint`, `rootRecoveryKeyFingerprint`), so a served chain
shorter than or diverging from one is refused as rollback or equivocation
across restarts and evictions, and an unpinned identity cannot poison an
honest user's checkpoint. Each row also keeps
[the chain it pins](client-sdk/trusted-user-identity.md#stored-device-chains),
which a later session extends instead of reading the chain from genesis.

A client cannot tell when a device signed: an artifact that cites a state the
device was active in verifies even if the device was removed afterwards.
Refusing what a removed device submits is the API's job, as the table above
says, so a client relies on the API for that.

An install signs with the enrolled device key it signed in with
([`document_write.rs`](../../packages/core/crates/tearleads-engine/src/sync/documents/document_write.rs)),
under a name citing the chain state its enrollment last verified. It signs with
the root key only when no enrolled device signer is active (before enrollment
completes, or in a restored session, which on an install without the root key
[loads its device key](user-device-pairing.md#staying-signed-in)), never after
the server refused its device key. Cold recovery (`recoverWithSeedPhrase`)
root-signs only the recovery device-chain state, discards the root keys, and
opens a device-backed session. The key is dropped when the session ends or the
identity changes.

The enrolled device also signs
[changes to organizations and shares](user-device-pairing.md#changing-organizations-and-shares).

## Managing devices

![Removing a device, in three lanes. The remaining install signs the next state dropping the device and opening a new key epoch, then rotates personal Admins/Members keys immediately; separately, admins' installs look at the members' keys of shared organizations once a day and rotate stale shared groups. The API stores the state, ends the removed device's sessions, and refuses its key. The removed install fails sign-in closed without root fallback, keeps local SQLite intact, and requires explicit recovery or re-pairing.](../diagrams/device-removal.svg)

`tearleads.devices`
([`installDevice.ts`](../../packages/client-sdk/src/client/session/installDevice.ts),
[`device_management.rs`](../../packages/core/crates/tearleads-engine/src/auth/device_management.rs))
reads the signed-in user's chain, verified from the root identity and checked
against the checkpoint the install holds:

- `list()`, `rename(deviceId, label)`, and `remove(deviceId)` inspect active
  devices, update sealed labels, and revoke a device (advancing the key epoch
  and retrying on commit races). See
  [who signs](user-device-pairing.md#changing-the-users-devices).
- `startPairing()`, `inspectPairing()`, `approvePairing()`, `pollPairing()`,
  `finishPairing()`, `cancelPairing()`, and `recoverWithSeedPhrase()` handle
  seedless public-key [pairing](user-device-pairing.md) and explicit cold
  recovery (see also [descriptors](user-device-descriptors.md)).

After the commit the remover stores the new epoch's secret and head, or forgets
its keys if it removed itself; seedless [log out](user-device-pairing.md#logging-out)
likewise tries to self-revoke before wiping local data. The API ends the removed
device's sessions and refuses its key for sign-in and signatures. When an
install verifies a chain that removed it (live read, enrollment check, or a
recovery, even one that then fails), it erases its device keys and epoch secrets
and writes a `removed` marker. Else its next sign-in gets the API's "Unknown
fingerprint" and sets `session.deviceSignInRemoved`. That answer is not signed,
so it erases nothing. Unsent changes are sent after a cold recovery or a
[pairing](user-device-pairing.md#pairing-an-install-again), the two ways back.

## Enrollment

![Device onboarding and sign-in enrollment paths plus stored enrollment transitions: registration commits genesis atomically, enrolled sign-in keeps what it holds while the head is its checkpoint and verifies and unwraps a chain that moved, pairing or cold recovery adds a new device, and removed installs erase keys until explicit recovery or re-pairing replaces the marker via allowRecoveryReplacement.](../diagrams/device-enrollment.svg)

Each sign-in ends with the enrollment check, in the same engine operation
([`device_enrollment.rs`](../../packages/core/crates/tearleads-engine/src/auth/device_enrollment.rs)):

- A user with no chain: refused (`EmptyDeviceChain`) so neither enrollment nor
  recovery ever signs a second version 1 (root sign-in stays unenrolled and logs
  the refusal; `recoverWithSeedPhrase` fails closed and logs out).
- A chain that already names this install: a head still at its checkpoint,
  as `POST /auth/verify` reports it, confirms the enrollment; a moved chain is
  verified against the checkpoint and held keys and its key epochs unwrapped.
- A chain that does not name this install: if root keys are loaded (such as an
  unpaired root sign-in), it unwraps epochs through the recovery key and signs a
  state adding the install; everyday additional installs instead pair seedlessly
  via public-key rendezvous, and explicit cold recovery uses
  `recoverWithSeedPhrase` ([user-device-pairing.md](user-device-pairing.md)).
- A chain that named this install and no longer does: the install overwrites
  its device private keys and key epoch secrets in its encrypted database and
  keeps a marker, so it is not enrolled again, which would undo a revocation.

The device keys are stored as pending before the state that names them is
sent. A sign-in that ends between the two, or a commit whose response is lost,
therefore never leaves the chain naming keys nobody holds: the next sign-in
finds the pending keys and either confirms them against the chain or sends the
same keys again.

A sign-in waits for enrollment, which costs an enrolled install no request
while its chain is unchanged (a retry, which has no sign-in response, reads one
empty page after its checkpoint), since each `enrolled` row is written with the
key epochs unwrapped at its checkpoint. An install joining a chain asks for the
chain and the head's envelopes together, judges the envelopes only against the
verified chain, and reads both again when they name different heads. A failed
enrollment does not undo the sign-in: after an unreachable server or a transient
local database lock, the engine [tries again](client-sdk/runtime-behavior.md)
while the session lasts. The chain read is bounded: each page must continue
where the last stopped. A chain that fails verification, or is older than the
install's checkpoint, is recorded as a security incident and stores nothing.

The stored enrollment is one closed state with a single transition rule,
[`save_user_device_enrollment`](../../packages/core/crates/tearleads-client/src/repos/devices/device_enrollments.rs),
checked inside the write transaction: ordinarily the device id never changes,
the status only moves forward, and the checkpoint never regresses or forks. An
explicit `allowRecoveryReplacement: true` transition (used only by
`recoverWithSeedPhrase` and `finishPairing`) allows cold recovery or re-pairing
to replace a `removed` marker with a fresh `deviceId` (`pending` at `>=` the
stored `chainVersion`, `enrolled` at a strictly higher `chainVersion`), so
concurrent tabs can neither overwrite each other's keys nor silently un-revoke
an install.

The install's device private keys, the key epoch secrets it has unwrapped, and
its checkpoint live in the `user_device_enrollments` table of the SDK's
encrypted local database. They exist nowhere else. A [local
backup](../backup-and-restore.md) neither exports that table nor replaces it on
restore, so a backup carried to another device never carries this one's keys.

## Limits

[`userDeviceStateWire.ts`](../../packages/validators/src/util/userDeviceStateWire.ts)
holds the bounds: 32 active devices, 4096 key epochs, a 128-byte device label,
a 128-byte device descriptor with a 64-byte operating system name, and 64
states per chain page. A chain holds at most 8192 states and 1024 devices over
its lifetime, which the transition rules enforce, because a verifier reads a
chain's whole history of hashes and fingerprints to extend it.

To prevent a compromised active device from exhausting those caps and locking
out root recovery ([#3619](https://github.com/a2f0/tearleads/issues/3619)),
device-signed transitions stop at lower soft caps (7168 states, 896 lifetime
devices, and 3584 key epochs), reserving 1024 states, 128 lifetime devices,
and 512 key epochs exclusively for root-signed states. Past those caps, active
seedless devices continue signing in and syncing, while any change of the chain
needs the recovery phrase. An active device that holds the root key
[signs with it there](user-device-pairing.md#changing-the-users-devices). All
bounds are in [hard limits](../limits-hard.md#user-device-chains). Chain
compaction to return to unbounded device-signed management is tracked in
[#3621](https://github.com/a2f0/tearleads/issues/3621).
