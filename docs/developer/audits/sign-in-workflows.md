# Sign-in workflows

What the page still does for sign-in, devices, two-factor, identity links and
local containers, what a dishonest server could do with each step, and an order
for moving the rest into the engine. It covers
[`engine-workflows/auth`](../../../packages/client-sdk/src/engine-workflows/auth/)
and
[`engine-workflows/containers`](../../../packages/client-sdk/src/engine-workflows/containers/).
It is the audit for step 4.3 of
[#4060](https://github.com/a2f0/tearleads/issues/4060) and slice B7a of
[#4105](https://github.com/a2f0/tearleads/issues/4105).

Line numbers are from `3bc45ccf7`. Re-check them before acting on any of it.

## Summary

- No file in the two folders signs, wraps or opens anything. An engine RPC
  already does that for every step. What the page still does is derive one pair
  of keys, hash two identity bundles, and decide which call to make next.
- The page holds the root keys of a root-key identity (package version 1) and
  sends them to the engine with each call that needs them. A device-backed
  identity (version 2) has only root public keys there. Device keys stay in the
  engine, except while a new device is being paired.
- The audit found [four gaps](#gaps). Two came with the move to the engine: after
  a device is removed, the app no longer rotates the keys that device still
  holds, except in one attempt right after the removal, and an install without
  root keys cannot change an organization. Both are fixed since, apart from the
  cases that [gap 1](#1-removed-devices-keep-their-access) still lists.
- The first move needs no engine change. Letting the unlock paths leave the
  page's WASM file needs one new engine service that answers before a database
  is open.

## What the page still does

### Key work on the page

| Step | Callers | Does a secret leave the worker? | Engine RPC |
| --- | --- | --- | --- |
| Derives both root key pairs from the seed phrase after a recovery, keeps the public halves and zeroes the rest ([`enginePairingAndDevices.ts:414`](../../../packages/client-sdk/src/engine-workflows/auth/enginePairingAndDevices.ts)) | `runRustEngineSeedPhraseRecovery`, from [`useDevicePairingAndRecoveryActions.ts:327`](../../../packages/app/src/providers/identity/useDevicePairingAndRecoveryActions.ts) | no, the page has the phrase already | `recoverWithSeedPhrase` derives the same keys. Not needed: the caller passes `rootIdentity`, which holds both public keys |
| Hashes an identity bundle again after the engine has checked it ([`engineIdentityLinks.ts:99`](../../../packages/client-sdk/src/engine-workflows/auth/engineIdentityLinks.ts)) | `useIdentityLinks.ts:82` | no, public keys only | `importVerifiedUser` compares `expectedBundleFingerprint` before it stores the pin |
| Hashes an identity bundle to write a link for another user (`engineIdentityLinks.ts:215`) | `useIdentityLinks.ts:30` | no | `importVerifiedUser` would have to return the bundle fingerprint |

### Secrets the page sends to the engine

None of these come back. They go in as base64 strings, which JavaScript cannot
zero afterwards.

| Secret | Sent with | Built in |
| --- | --- | --- |
| Both root key pairs | `register`, `enrollDevice` | `buildRootKeysFromIdentity` ([`engineAuthSessionHelpers.ts:83`](../../../packages/client-sdk/src/engine-workflows/auth/engineAuthSessionHelpers.ts)), `resolveMutationActor` ([`engineDeviceIdentityHelpers.ts:56`](../../../packages/client-sdk/src/engine-workflows/auth/engineDeviceIdentityHelpers.ts)) |
| Both root key pairs | `renameDevice`, `updateDeviceDescriptor`, `removeDevice` and the rotation after it, whenever the identity holds them, even on an enrolled install. The SDK looks for the enrolled device only when it gets `apiBaseUrl`, and the app passes none ([`useDevicesSectionActions.ts:84`](../../../packages/app/src/mini-apps/identity-manager/devices/useDevicesSectionActions.ts)) | `resolvePreferredDeviceActor` (`engineDevicesAndTwoFactor.ts:98`) |
| Both root key pairs | `approveDevicePairing`, whenever the identity holds them, even on an enrolled install | `enginePairingAndDevices.ts:330` |
| Root signing key | `login` while the install is not enrolled | [`engineAuthLoginHelpers.ts:182`](../../../packages/client-sdk/src/engine-workflows/auth/engineAuthLoginHelpers.ts) |
| Root signing key | `twoFactorSetup`, `twoFactorEnable`, always | [`engineTwoFactorWorkflow.ts:170` and `:214`](../../../packages/client-sdk/src/engine-workflows/auth/engineTwoFactorWorkflow.ts) |
| Root recovery key | `listDevices`, whenever the identity holds it, even on an enrolled install | [`engineDevicesAndTwoFactor.ts:70`](../../../packages/client-sdk/src/engine-workflows/auth/engineDevicesAndTwoFactor.ts) |
| Seed phrase | `recoverWithSeedPhrase` | `enginePairingAndDevices.ts:378` |
| Root signing key | Outside the two folders: `syncInstallCredentials` while the install is not enrolled, and organization changes always | `resolveSignerMaterial` ([`engineLiveSyncCredentials.ts:89`](../../../packages/client-sdk/src/engine-workflows/engineLiveSyncCredentials.ts)) |
| Root recovery key | Outside the two folders: `syncInstallCredentials` and organization changes, whenever the identity holds it | `resolveEncryptionSecretKeys` (`engineLiveSyncCredentials.ts:128`) |

These do come back to the page: the session token, the remembered two-factor
token, recovery codes, the authenticator secret, and the pairing token with its
secret nonce. The user has to see the last three. The tokens are handed out once,
for a claim token.

Pairing also moves the new device's secret keys through the page. It starts in a
temporary engine, because the account's database cannot be open yet, and
[`enginePairingInitiator.ts:69`](../../../packages/app/src/providers/engine/enginePairingInitiator.ts)
carries the session to the engine that finishes it.

### Decisions around the calls

Each of these strings engine calls together, so a page that closes halfway leaves
the rest undone.

| Step | What the page decides |
| --- | --- |
| `resolveEngineLoginKey` (`engineAuthLoginHelpers.ts:105`) | Whether to sign in with the device key or the root key, or not at all. Every failed lookup refuses |
| `ensureRootLoginDeviceEnrolled` (`:324`) | Whether to enroll after a sign-in. It skips the engine's chain read when the head in the login answer equals the stored one, then rotates the personal organization when the user has more than one key epoch, and ignores a failure |
| `removeEngineDevice` (`engineDevicesAndTwoFactor.ts:253`) | Removes the device, then asks for the rotation in a second call |
| `registerViaEngine` ([`engineAuthActions.ts:362`](../../../packages/client-sdk/src/engine-workflows/auth/engineAuthActions.ts)) | Registers, signs in with the returned challenge, then records the account |
| Session renewal and logout | Which session is still wanted, and how long to wait. No keys |

### Containers

The container and document operations read and write only the local projection.
They send no keys and see no answer from the server. The engine's sync lane
signs and wraps later, and since
[#4118](https://github.com/a2f0/tearleads/pull/4118) it compares the target with
the stored checkpoints first. Three of them take several calls:

- `foldLocalContainerIntoRemoteSibling`
  ([`engineSystemContainerOps.ts:119`](../../../packages/client-sdk/src/engine-workflows/containers/engineSystemContainerOps.ts))
  relinks each document, then deletes the empty folder. An interrupted run
  leaves both folders, and the next one continues.
- `copyEngineDocumentToContainer`
  ([`engineDocumentLinks.ts:143`](../../../packages/client-sdk/src/engine-workflows/containers/engineDocumentLinks.ts))
  passes the document's text through the page. Only the last call writes.
- `cancelEngineDocumentMove` (`engineDocumentLinks.ts:87`) reads the pending
  move, then asks the engine to reverse it, which the engine does in one step.

They can move for speed or tidiness, not for security.

## What the server could do

"Older" is an answer that was validly signed once. "Made up" is one the server
wrote itself.

| Operation | Older answer | Made-up answer |
| --- | --- | --- |
| Any read of the user's own device chain | Refused once the install has a checkpoint: `verify_against_stored_checkpoint` ([`device_chain_pins.rs:132`](../../../packages/core/crates/tearleads-engine/src/auth/device_chain_pins.rs)). Without one, see [gap 3](#3-an-older-device-chain-on-a-fresh-install) | Refused: every link is verified from the pinned root key. An empty chain is the exception, see [gap 2](#2-a-second-first-state) |
| `renameDevice`, `updateDeviceDescriptor`, `removeDevice`, `approveDevicePairing` | Refused. They start from `require_chain` ([`device_management.rs:231`](../../../packages/core/crates/tearleads-engine/src/auth/device_management.rs)), and these installs have a checkpoint | Refused |
| `finishDevicePairing` | Refused, even on a new install: the chain must contain the state the approving device named, under a tag keyed by the nonce in the pairing code ([`device_pairing.rs:389`](../../../packages/core/crates/tearleads-engine/src/auth/device_pairing.rs)) | Refused |
| `inspectDevicePairing` | Nothing to replay | Refused: the keys must match the commitment in the code |
| `login`, `twoFactorSetup`, `twoFactorEnable` | A signature names the API's origin, the key and one challenge, so it is no use elsewhere | The user id, organization and root folder are the server's word. A user id that disagrees with the pinned key is refused. The sync lane only acts on a named root folder that it has already synced |
| Skipping enrollment | The server can repeat an old head and hide a newer one. That is withholding, which no client can detect | The same |
| `flushPersonalOrgRotation` | Policies and containers are compared with their checkpoints. A fresh install has the documented cold-start limit | Refused |
| `importVerifiedUser` | Keys never change, so there is no older answer | Refused for a link, which carries the fingerprint. Pinned as `observed` otherwise, which is not enough to add a contact or a new member |
| `listSessions`, `twoFactorStatus` | The server can hide a session or misreport the status | The same. Nothing is signed or wrapped from either |

## Gaps

### 1. Removed devices keep their access

**Mostly closed.** If the rotation of the personal organization fails, the install
that removed the device finishes it, after a restart too, and so does any other
install once it signs in with its root keys
([when it runs](../client-sdk/runtime-behavior.md#key-rotation-after-a-removed-device)).
In shared organizations an administrator's install finds the outdated groups with
a [daily look](../client-sdk/runtime-behavior.md#shared-organizations), also if
another administrator signed them. These cases are still open, and each needs a
change in the engine:

- **The user's other installs do not hear of the new key** if they were paired or
  recovered, or restart with a stored session. Only `enrollDevice` refreshes the
  stored keys, and it needs root keys. Nothing they receive says that the keys
  changed, so they do not look.
- **A removal whose answer never arrived**, because the connection broke or the
  app closed, leaves no trace on the install that sent it. The engine writes its
  marker before the request, but undoes every write of a step that waits for an
  answer. Nothing rotates until a sign-in with root keys brings the new key.
- **A shared group can stay on the old key for a day**, or longer if no
  administrator's client runs, because the server does not announce new keys.
- **A group with a deleted folder** does not rotate, see
  [engine cutover gaps](engine-cutover-gaps.md#3-a-deleted-folder-blocks-group-changes).
- **A personal organization with a member this install never verified** does not
  rotate, for example one that another administrator added. The engine has no
  pinned identity for them and stops. Sharing and the rotation of shared
  organizations ask the signed member list instead, and this one does not.

The rest of this section describes `3bc45ccf7`.

Removing a device ends its sessions and opens a new key epoch for the user. The
device still holds the keys of every group the user belongs to, until those
groups rotate. [User device state](../user-device-state.md) promises both
halves: the personal organization rotates at once, "with durable pending retry",
and administrators of shared organizations "automatically rotate stale shared
groups when they sync".

Neither happens in the app today:

- **Shared organizations never rotate.** The engine does it when
  `flushPersonalOrgRotation` is sent with `includeAllMembers`, and nothing in the
  app or the SDK sends that.
- **The personal rotation is tried once.** If it fails, or the page closes first,
  the engine keeps a marker, but reads it only when the page sends the operation
  again. Short of removing another device, only `ensureRootLoginDeviceEnrolled`
  does that after the removal. It
  runs for identities that hold root keys, and returns early when the stored head
  equals the server's, as it does on the install that removed the device. An
  install without root keys never gets there.

Recovery with `removeOtherDevices` never tries. The engine sets the same marker
([`device_recovery_enroll.rs:277`](../../../packages/core/crates/tearleads-engine/src/auth/device_recovery_enroll.rs)),
but the page sends nothing after it, and a recovered install has no root keys. No
screen in the app offers that option today.

The calls were lost when
[#4006](https://github.com/a2f0/tearleads/pull/4006) removed the old client
runtime. Until then `deviceKeySelfRefresh.ts` and
`sharedGroupEpochRotationPorts.ts` made them. The scenarios that cover this,
`sharedGroupAutoRotation` and `deviceRemovalKeyIsolation`, still passed because
the test harness sent both operations itself, until both calls were removed
([`engineDeviceOrgFacade.ts`](../../../packages/bob-and-alice/src/harness/engineDeviceOrgFacade.ts),
[`engineDeviceAuthFacade.ts`](../../../packages/bob-and-alice/src/harness/engineDeviceAuthFacade.ts)).

Both halves were reproduced by switching the harness calls off. In
`sharedGroupAutoRotation`, the shared group then stays on the old key epoch until
the 20-second wait ends. In a temporary scenario, the personal rotation fails
because the API is unavailable, and the install that removed the device
restarts. With the harness calls it rotates. Without them it had not rotated
after 40 seconds.

An honest API refuses the removed device. With a server that cooperates, whoever
holds that device goes on reading what is written to those groups.

### 2. A second first state

`enroll_user_device` and `recover_with_seed_phrase` sign a new version 1 with the
root key when the server says the user has no device chain
([`device_enrollment_helpers.rs:262`](../../../packages/core/crates/tearleads-engine/src/auth/device_enrollment_helpers.rs),
[`device_recovery_enroll.rs:87`](../../../packages/core/crates/tearleads-engine/src/auth/device_recovery_enroll.rs)).
Registration stores version 1 in the same transaction as the user, so an honest
server never says that. An install with a checkpoint refuses. One without signs,
and the user then has two histories, both signed by the root key. The new one
holds a fresh secret that only this install knows, so nothing leaks, but the user
is split from their other devices and the app reports success. The guide calls
this a fallback for accounts from before device chains, and there are none.

### 3. An older device chain on a fresh install

A root-key sign-in or a recovery on an install without a checkpoint accepts an
older chain. The new state then extends a head that still lists a device removed
later, under a key that device holds. A server that cooperates with that device
can read what is wrapped to the user from this install. Recovery with
`removeOtherDevices` avoids this for the user's own key, because it opens a new
one and wraps it only to this install. The groups still have to rotate, see
[gap 1](#1-removed-devices-keep-their-access). The same limit is documented for
[organizations and containers](../../security-guarantees/boundaries.md#rollback-and-split-view),
but not for the user's own devices. Pairing does not have it.

Nothing on the install can close this, so the fix is to document it. Once gap 1
is closed, recovery could also offer to remove the other devices.

### 4. Paired installs cannot change an organization

**Fixed** since, as step 2 of the order proposes
([how](../user-device-pairing.md#changing-organizations-and-shares)). What
follows describes `3bc45ccf7`.

This one is a broken feature, not a way in for the server. Creating a group,
changing its members and sharing with a group are signed by the key that
`resolveSignerMaterial` finds: the runtime's `artifactSigner`, or else the root
signing key. The app's runtime always sets `artifactSigner` to `null`
([`engineRuntimeShell.ts:199`](../../../packages/client-sdk/src/client/runtime/engineRuntimeShell.ts)).
The old runtime filled it with the device key, until #4006 removed it. So:

- An install that was paired or recovered has no signer. Organization changes
  fail with "Organization signing context is unavailable", and sharing returns
  `false`.
- An install with root keys signs these changes with the root key, even when it
  is enrolled. [User device state](../user-device-state.md) says it uses the
  device key.

The harness fills in the device key from the database
([`engineDeviceSecondaryFacades.ts:167`](../../../packages/bob-and-alice/src/harness/engineDeviceSecondaryFacades.ts)),
so the `devicePairing` scenario for paired installs passes. With the runtime's
own value in its place, that scenario fails at `createGroup` with the error
above. The case with root keys was read in the code, not run.

## Tests

| Area | Exists | Missing |
| --- | --- | --- |
| Older, forked or mismatched chains | `auth_device_security_tests.rs:38`, `sync_device_chain_security_tests.rs` | an empty or older chain on an install without a checkpoint |
| Rotation after a removal | `admin_personal_org_rotation_tests.rs:303` and `:354`, the two scenarios above, `deviceRemovalRotationRetry`, `sharedOrgKeyLook`, and the `admin_shared_org_rotation` and `admin_key_look` tests | a shared organization whose rotation stops halfway, against the real API |
| Organization changes from a paired install | the `devicePairing` scenario | anything that uses the signer the app supplies |
| Sign-in, recovery, pairing, two-factor | `engineAuthWorkflows`, `engineAuthRaces`, `engineAuthHooks` and `engineIdentityHooks` integration tests in [`packages/app/src/providers/engine`](../../../packages/app/src/providers/engine/), `deviceSignIn` and `devicePairing` scenarios | a direct test of `resolveEngineLoginKey` for each lookup that fails |
| Interrupted multi-step operations | none found | a fold or a removal that stops between two calls |

## Proposed order

One PR each. Steps 1 to 4 close the gaps and come before any move. "The shared
files" are `remote.proto`, `remote_operations.rs`, `workflow-policies.json` and
`coLocatedRustEngineWorkflowPolicies.ts`, which the organization work in #4060 is
changing too.

1. **Start the rotations again** (done, for shared organizations with a daily
   look). Send both operations from the SDK after an authenticated sync start and
   after a membership refresh, with the enrolled device as the actor, so no
   secret leaves the page. That needs `apiBaseUrl` in each call, or the SDK falls
   back to the root keys. Delete the harness's own calls in the same PR, so that
   the scenarios fail without the fix. Add the restart case for the install that
   removed the device, and a recovery that removes the others. Changes
   `engine-workflows/auth`, its callers and the
   [scenarios](../../../packages/bob-and-alice/), and none of the shared files.
   Step 8 moves the trigger into the engine.
2. **Sign organization changes with the device key.** Done, see
   [gap 4](#4-paired-installs-cannot-change-an-organization).
3. **Refuse an empty chain** in enrollment and recovery. Engine only. Several
   tests start from an empty chain and need a registered user instead.
4. **Document the fresh-install limit** for a user's own devices.
5. **Drop the second derivation in recovery.** Pass `rootIdentity` through. SDK
   only. In a second PR, make every device change use the enrolled device when
   there is one: pass `apiBaseUrl` from the three callers in the app, do the same
   lookup for `approveDevicePairing`, and test that an enrolled install with root
   keys sends `enrolledDevice`.
6. **Drop the second bundle check**, and let `importVerifiedUser` return the
   bundle fingerprint for a new link. Its answer is JSON, so `remote.proto` stays
   as it is. The cached identities must carry the fingerprint too, and a link to
   the user's own account needs another source for it: today
   `resolveEngineVerifiedIdentity` answers that case from the page's keys
   (`engineIdentityLinks.ts:127`). After steps 5 and 6, nothing in
   `engine-workflows/auth` reaches the page's WASM.
7. **An identity service that needs no open database.** It creates an identity,
   derives one from a phrase, and checks and exports a key package. It needs a
   new service in the engine, an exception in the worker's `requireOpen`, and the
   same in the native engine. It can also hold a pairing session, so that new
   device keys stop crossing the page.
8. **Sign-in and removal as single operations.** The engine picks the key, signs
   in, enrolls and rotates. Removal includes its rotation and its retry. The page
   keeps only the outcome. Changes the shared files.
9. **Keep root keys in the worker.** The service from step 7 holds them for the
   open identity, and calls name that identity instead of carrying keys. One PR
   each for registration and sign-in, for devices, for two-factor, and for the
   credentials that sync and organization changes send. The first three end with
   `signing_secret_key`, `unwrap_secret_key` and `root_keys` gone from the auth
   requests. The last one stops filling `signer_secret_key` and
   `user_secret_keys_by_fingerprint` in `sync.proto` from the page. Changes the
   shared files and `engine-workflows/org`.

### What frees the unlock paths

Step 7 alone lets the unlock paths of root-key identities leave the page's WASM
file, which is step 8 of the
[page WASM audit](page-wasm-callers.md#proposed-order-for-b6). The page would
still hold the keys. Step 9 is what takes them off the page, and it saves no
download. Steps 5 and 6 remove the two `auth` entries from that audit's
[Phase 4 table](page-wasm-callers.md#phase-4).
