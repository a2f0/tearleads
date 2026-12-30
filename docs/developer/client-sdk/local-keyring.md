# Client SDK: Local Keyring

Part of the [client SDK guide](../client-sdk.md).

## Local Keyring

The SDK exports [local keyring](../../glossary/keys.md#local-keyring) helpers for
host-controlled
[at-rest secrets](../../security-guarantees/access-and-content.md#local-at-rest-key-wrapping):

```ts
import {
  createBrowserLocalKeyring,
  createLocalKeyring,
  createWebViewLocalKeyring,
} from "@tearleads/client-sdk";

const keyring = createLocalKeyring({
  keystore: platformWrappingKeyKeystore,
  manifestStore: persistedManifestStore,
});

const session = await keyring.getOrCreateSession({
  namespace: "tearleads",
  accountId: userId,
  signingFingerprint,
});
```

Browser hosts can use the built-in durable wiring:

```ts
const keyring = createBrowserLocalKeyring();
```

[`createBrowserLocalKeyring()`](../../../packages/client-sdk/src/client/localKeyring/browser.ts)
stores both the JSON manifest and the wrapping-key handle in IndexedDB (the
manifest falls back to localStorage where IndexedDB is unavailable); the
wrapping key is a non-extractable AES-GCM `CryptoKey`. The wrapped account-root
secret and browser `CryptoKey` survive same-origin app restarts;
`keyring.deleteSession(scope)` removes both
([storage layout](../../storage-layout.md#outside-opfs) names the databases and
stores). Hosts that need custom storage can compose
[`createIndexedDbWrappingKeyKeystore(...)`](../../../packages/client-sdk/src/client/localKeyring/indexedDbKeystore.ts)
with an explicit manifest store.

Native shells (Electrobun and Capacitor) inject a host-backed
[`WrappingKeyKeystore`](../../../packages/client-sdk/src/client/localKeyring/types.ts)
built with
[`createNativeBridgeWrappingKeyKeystore`](../../../packages/client-sdk/src/client/localKeyring/nativeBridgeKeystore.ts)
through `createWrappingKeyKeystore` and a host-backed
[`LocalKeyringManifestStore`](../../../packages/client-sdk/src/client/localKeyring/types.ts)
built with
[`createNativeBridgeLocalKeyringManifestStore`](../../../packages/client-sdk/src/client/localKeyring/nativeBridgeManifestStore.ts)
through `createLocalKeyringManifestStore` in
[`AppHostConfig`](../../../packages/app/src/host/AppHostConfig.ts) — using
macOS Keychain, Windows Credential Manager, Linux D-Bus Secret Service, iOS
Keychain, or Android Keystore for wrapping keys and native OS app-data storage
(`Utils.paths.userData/native-keyring/` on Electrobun,
`Application Support/tearleads/keyring/` on iOS,
`noBackupFilesDir/tearleads/keyring/` on Android) for manifests — so neither
raw wrapping-key bytes nor local keyring manifests depend on WebView
IndexedDB while `LocalKeyringLockProvider` keeps optional PIN locking enabled.
On upgrade from an earlier `"raw-bytes"` install, the native bridge keystore
lazily unwraps pre-existing `"browser-indexeddb"` manifests (plain or
PIN-locked), atomically re-wraps them onto the OS keystore, and deletes the
superseded IndexedDB raw-bytes key; fresh installs never open the legacy
IndexedDB wrapping-key store. On Linux, Electrobun pins its resolved keystore
mode (`os-keychain` with native manifests under `userData/native-keyring/` vs
headless `browser-indexeddb` keeping both non-extractable Chromium CEF
`CryptoKey`s and manifests together in IndexedDB) across boots until a device
reset. Native Capacitor
iOS and Android boots require the native OS keystore and fail closed without
falling back to `raw-bytes` in WebView IndexedDB. Standalone WKWebView-only
shells lacking a native keystore bridge retain
[`createWebViewLocalKeyring()`](../../../packages/client-sdk/src/client/localKeyring/browser.ts)
and `localKeyringKeyMaterialStorage: "raw-bytes"` so WebKit never throws
`DataCloneError` on non-extractable `CryptoKey` writes. Raw-byte storage is
weaker at rest and does not interchange with `CryptoKey` or native OS keystore
records. [Soft limits](../../limits-soft.md#keyring-and-indexeddb) lists
WKWebView's other IndexedDB constraint.

[`createPinCodeBrowserLocalKeyring({ pinCode })`](../../../packages/client-sdk/src/client/localKeyring/localKeyringPinCode.ts)
enables opt-in PIN locking.

[`WrappingKeyKeystore`](../../../packages/client-sdk/src/client/localKeyring/types.ts)
is the platform boundary. Browser, Electrobun, iOS, and Android hosts should
implement it with their keychain or secure storage primitive. The SDK stores
only a manifest containing a wrapped account-root secret;
[HKDF](../../cipher-suites.md#key-derivation) over the unwrapped account root
derives:

- `session.sqliteKey` for SQLCipher/SQLite initialization
- `session.blobStoreKey` for encrypted local blob storage
- `session.identityPersistenceKey` for persisted identity-key material
- additional 32-byte keys through `session.deriveKey(purpose)`

Command-line hosts do not use `WrappingKeyKeystore` or this local keyring:
standalone native Rust `tearleads-cli` stores saved recovery credentials in the
native OS keychain via `tearleads-host` (macOS `Security.framework` and Linux
D-Bus Secret Service;
[`keychain.rs`](../../../packages/core/crates/tearleads-host/src/keychain.rs)),
and derives local SQLite and blob keys via HKDF-SHA-256 from the identity's
signing private key.

The manifest is explicit JSON with format
`tearleads.local-keyring.manifest`. Hosts persist it through
[`LocalKeyringManifestStore`](../../../packages/client-sdk/src/client/localKeyring/types.ts),
and can serialize or parse it with
[`serializeLocalKeyringManifest(...)`](../../../packages/client-sdk/src/client/localKeyring/manifest.ts)
and
[`parseLocalKeyringManifest(...)`](../../../packages/client-sdk/src/client/localKeyring/manifest.ts).
Stores can also implement optional `createManifestIfAbsent(manifest)` so
concurrent sessions converge on one root key instead of overwriting each other;
the IndexedDB store backs it with an atomic `IDBObjectStore.add()` plus
`ConstraintError` reload, whereas the `localStorage` fallback (used only when
IndexedDB is unavailable) and memory store perform a same-thread
check-then-write.
The wrapped root envelope uses format `tearleads.wrapped-local-secret` and binds
the wrapping context to the normalized scope plus key purpose.

Scopes are part of derivation and wrapping associated data:
`namespace` is required, while `accountId` and `signingFingerprint` are optional
isolation fields.
[`localKeyringScopeKey(scope)`](../../../packages/client-sdk/src/client/localKeyring/scope.ts)
provides the canonical storage key when a manifest store needs a stable index.

[`createMemoryWrappingKeyKeystore()`](../../../packages/client-sdk/src/client/localKeyring/memory.ts)
and `createMemoryLocalKeyringManifestStore()` are process-local helpers for
tests and development, not a durable or platform-secure keychain. The browser
IndexedDB helper is durable but origin-bound: same-origin code can ask the
stored `CryptoKey` to unwrap the local secret even though it cannot export the
key bytes. Hosts needing unlock can use
[`createPinCodeWrappingKeyKeystore`](../../../packages/client-sdk/src/client/localKeyring/localKeyringPinCode.ts),
passphrases, OS keychains, or secure enclaves.

Call `session.dispose()` when done with a local keyring session; it zeroes
the session's in-memory root and derived byte keys.
Built-in keyrings implement optional `close()` for resource release; caller-held
sessions stay valid until `session.dispose()`.

Session snapshots retain `rootAcknowledgments` separately from `containerId`,
which is the selected local view. Only
[`bindEngineSessionRoot`](../../../packages/client-sdk/src/engine-workflows/auth/engineSessionRoot.ts)
confirms them, from roots that the engine verified; the answer to a login or a
renewal names no folder to the session. A host restoring an encrypted session
must persist and restore these acknowledgements; a restored one counts only
after the engine confirmed it, and one that differs is replaced and recorded as
an incident. New documents and system folders go to
`session.documentContainerId`: the confirmed root of the selected organization
or, in the user's own organization, the root made on this device until then.
Passing a view container to `setContext` never changes it.

It is null in an organization of somebody else whose root is not verified yet.
The engine checks every listed root in the background and repeats a check that
got no verdict, so this is limited to the time until the first check with a
connection. A document made meanwhile has no folder and is not uploaded.
[`engineUnfiledDocuments.ts`](../../../packages/client-sdk/src/engine-workflows/documents/engineUnfiledDocuments.ts)
files it into the root as soon as that is known. It remembers such documents
only while the page is open; after that they stay in Recovery.

Session state is explicit. `session.registerIdentity(options)` persists the
current identity and canonical IDs and marks `pendingInitialSignIn` until the
first sign-in completes, an explicit logout or refusal clears it, or the
identity resets; hosts persisting an encrypted session carry
`pendingInitialSignIn` so an interrupted first sign-in resumes on reload
without undoing explicit logouts. With keys, a container, and the database
ready, registration can recover an unconfirmed response through login:

```ts
const registration = await tearleads.session.registerIdentity({
  acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
});
if (registration && !("status" in registration)) {
  await tearleads.session.login(registration.challenge);
} else {
  await tearleads.session.login();
}
```

Registration validates local public keys before contacting the API, then
[pins](../../glossary/principals.md#identity-pin) only the confirmed user.
[`SessionRegistrationRefusal`](../../../packages/client-sdk/src/client/session/sessionIdentityTrust.ts)
identifies an `identity-already-bound` result with the previously bound
`userId`; no registration request is sent. Try login first. If the environment
was intentionally reset, clear local app data before registering again. A `null`
result still covers an unavailable prerequisite or unconfirmed response. Restore
missing prerequisites before retrying; login requires the signing key.

A platform operator can suspend an account. Its login, including the automatic
renewal of an expired session, then rejects with an error named
`AccountSuspendedError` and clears the session, so the expired session's
requests stop renewing. Retrying cannot succeed until the suspension is lifted;
name the reason instead of reporting a generic failure.

An identity can turn on two-factor authentication through
[`@tearleads/client-sdk/engine-workflows`](../../../packages/client-sdk/src/engine-workflows/auth/engineTwoFactorWorkflow.ts)
(`getEngineTwoFactorStatus`, `beginEngineTwoFactorSetup`,
`enableEngineTwoFactor`, `disableEngineTwoFactor`,
`regenerateEngineTwoFactorRecoveryCodes`; a refused call throws
`TwoFactorRequestError` with the server's `code`). On `createEngineRuntimeShell`,
`tearleads.twoFactor` is retired (matching `tearleads.devices` and
`tearleads.organizations`) and rejects every method in rust-engine mode. Once
enabled, sign-in needs a second factor. `session.login(challengeHex?, twoFactor?)`
takes a
[`SessionTwoFactorCode`](../../../packages/client-sdk/src/client/session/sessionTypes.ts),
an authenticator or recovery code with `rememberDevice`. Without one, or with a
code that misses, login rejects with
[`TwoFactorLoginError`](../../../packages/api-client/src/twoFactorLogin.ts) and
its `code` (`two_factor_required`, `two_factor_invalid`, or `two_factor_locked`)
and clears the session; ask the person for a code and log in again. Automatic
renewal cannot answer it either. A remembered device's token arrives in
`SessionSnapshot.twoFactorDeviceToken` and is sent with each later sign-in for
30 days. Persist it with the session: it survives `logout`, and the SDK forgets
it when the server refuses it or the identity turns two-factor off. Clear it on
an identity switch, since it names the previous identity's account.

`getCachedEngineTwoFactorStatus`, `readCachedEngineTwoFactorStatus`, and
`subscribeEngineTwoFactorStatus` cache and publish the last learned status per
`EngineClient` and session token, dropping stale entries whenever the token
changes or a mutation overtakes an in-flight read. `requiredByOrganizationIds`
lists the organizations that refuse this session until it passes a second
factor. Their server routes answer it with 403 and code
`organization_two_factor_required`, which, unlike an access denial, keeps the
organization's local data. Writes and moves it refuses stay queued, not denied,
and `enableEngineTwoFactor` wakes them with `syncNow({ resetBackoff: true })`
once this session passes a second factor. An administrator sets the requirement
per member with
[`createEngineOrgManagerActions`](../../../packages/client-sdk/src/engine-workflows/org/engineOrgManagerActions.ts)'s
`setRosterTwoFactorRequired(userId, required)`, and directory users report it as
`twoFactorRequired`.

[`prepareStoreRestoreOrganization`](../../../packages/client-sdk/src/engine-workflows/org/engineOrgProvision.ts)
durably replays one fresh restore organization through the Rust engine. Claim
the store subscription on the server, bind and activate the organization, then
call [`completeStoreRestoreOrganization`](../../../packages/client-sdk/src/engine-workflows/org/engineOrgProvision.ts)
to forget the stored provisioning attempt so a later restore starts fresh.
