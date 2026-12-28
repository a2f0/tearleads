/**
 * Public seam for the on-device local keyring: a wrapped account-root secret in
 * a manifest, HKDF-derived per-purpose keys, and the pluggable
 * {@link WrappingKeyKeystore} / {@link LocalKeyringManifestStore} backends the
 * host platform supplies. Implementation lives beside this entry; callers
 * (including `./localKeyringPinCode`) import from here.
 */
export type { BrowserLocalKeyringOptions } from "./browser";
export {
  createBrowserLocalKeyring,
  createBrowserLocalKeyringManifestStore,
  createWebViewLocalKeyring,
  resolveBrowserLocalKeyringManifestStore,
} from "./browser";
export {
  assertEnvelopeContextMatches,
  assertWrappedLocalSecretEnvelope,
  readWrappedLocalSecretEnvelope,
} from "./envelope";
export { createIndexedDbWrappingKeyKeystore } from "./indexedDbKeystore";
export { createIndexedDbLocalKeyringManifestStore } from "./indexedDbManifestStore";
export {
  readObject,
  readString,
  readVersion1,
} from "./jsonReaders";
export { createLocalStorageLocalKeyringManifestStore } from "./localStorageManifestStore";
export {
  parseLocalKeyringManifest,
  serializeLocalKeyringManifest,
} from "./manifest";
export {
  createMemoryLocalKeyringManifestStore,
  createMemoryWrappingKeyKeystore,
} from "./memory";
export type { NativeBridgeKeystoreTransport } from "./nativeBridgeKeystore";
export { createNativeBridgeWrappingKeyKeystore } from "./nativeBridgeKeystore";
export type {
  NativeBridgeLocalKeyringManifestStoreOptions,
  NativeBridgeManifestCreateResult,
  NativeBridgeManifestTransport,
} from "./nativeBridgeManifestStore";
export {
  createNativeBridgeLocalKeyringManifestStore,
  localKeyringManifestScopeHash,
} from "./nativeBridgeManifestStore";
export { assertNonEmptyString, copyBytes } from "./primitives";
export {
  canonicalLocalSecretContext,
  localKeyringScopeKey,
  normalizeLocalKeyringScope,
} from "./scope";
export { createLocalKeyring } from "./service";
export {
  decodeLocalKeyringSqliteKey,
  encodeLocalKeyringSqliteKey,
} from "./sqliteKey";
export type {
  LocalKeyPurpose,
  LocalKeyring,
  LocalKeyringManifest,
  LocalKeyringManifestStorage,
  LocalKeyringManifestStore,
  LocalKeyringScope,
  LocalKeyringSession,
  LocalSecretContext,
  UnwrapLocalSecretInput,
  WrapLocalSecretInput,
  WrappedLocalSecretEnvelope,
  WrappingKeyHandle,
  WrappingKeyKeystore,
  WrappingKeyMaterialStorage,
} from "./types";
export {
  LOCAL_KEYRING_MANIFEST_FORMAT,
  WRAPPED_LOCAL_SECRET_FORMAT,
} from "./types";
