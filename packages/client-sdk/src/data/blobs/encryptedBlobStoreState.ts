import type { BlobBytes, BlobStore } from "./blobContracts";
import type { BlobChunkAeadCipher } from "./encryptedBlobByteSource";

export type EncryptedBlobStoreKeyConfig =
  | {
      readonly kind: "passphrase";
      readonly materialPromise: Promise<CryptoKey>;
    }
  | {
      readonly keyPromise: Promise<CryptoKey>;
      readonly kind: "cryptoKey";
    }
  | {
      readonly aead: BlobChunkAeadCipher;
      readonly key: BlobBytes;
      readonly kind: "aead";
    };

export type EncryptedBlobStoreState =
  | {
      readonly keyConfig: EncryptedBlobStoreKeyConfig;
      readonly status: "open";
    }
  | {
      readonly status: "closed";
    };

export type EncryptedBlobStoreEvent = { readonly type: "close" };

export interface EncryptedBlobStoreTransitionResult {
  readonly keyToZeroize: BlobBytes | null;
  readonly nextState: EncryptedBlobStoreState;
}

/**
 * Pure lifecycle transition for {@link EncryptedBlobStore}. Moving from `open`
 * to `closed` drops the active key configuration from state and hands back any
 * raw AEAD key buffer so the caller zeroes it on exit.
 */
export function transitionEncryptedBlobStoreState(
  state: EncryptedBlobStoreState,
  event: EncryptedBlobStoreEvent,
): EncryptedBlobStoreTransitionResult {
  if (event.type === "close" && state.status === "open") {
    return {
      keyToZeroize:
        state.keyConfig.kind === "aead" ? state.keyConfig.key : null,
      nextState: { status: "closed" },
    };
  }
  return { keyToZeroize: null, nextState: state };
}

export type LazyEncryptedBlobStoreState =
  | { readonly status: "idle" }
  | {
      readonly initId: number;
      readonly promise: Promise<BlobStore>;
      readonly status: "initializing";
    }
  | { readonly status: "ready"; readonly store: BlobStore }
  | { readonly status: "closed" };

export type LazyEncryptedBlobStoreEvent =
  | {
      readonly initId: number;
      readonly promise: Promise<BlobStore>;
      readonly type: "start";
    }
  | {
      readonly initId: number;
      readonly store: BlobStore;
      readonly type: "resolve";
    }
  | { readonly initId: number; readonly type: "reject" }
  | { readonly type: "close" };

export interface LazyEncryptedBlobStoreTransitionResult {
  readonly nextState: LazyEncryptedBlobStoreState;
  readonly storeToClose: BlobStore | null;
}

/**
 * Pure lifecycle transition for {@link createLazyEncryptedBlobStore}, ensuring
 * concurrent `close()` calls cancel in-flight initialization and close any
 * resolved store without leaking open key material.
 */
export function transitionLazyEncryptedBlobStoreState(
  state: LazyEncryptedBlobStoreState,
  event: LazyEncryptedBlobStoreEvent,
): LazyEncryptedBlobStoreTransitionResult {
  switch (event.type) {
    case "start":
      if (state.status !== "idle") {
        return { nextState: state, storeToClose: null };
      }
      return {
        nextState: {
          initId: event.initId,
          promise: event.promise,
          status: "initializing",
        },
        storeToClose: null,
      };
    case "resolve":
      if (state.status === "initializing" && state.initId === event.initId) {
        return {
          nextState: { status: "ready", store: event.store },
          storeToClose: null,
        };
      }
      return { nextState: state, storeToClose: event.store };
    case "reject":
      if (state.status === "initializing" && state.initId === event.initId) {
        return { nextState: { status: "idle" }, storeToClose: null };
      }
      return { nextState: state, storeToClose: null };
    case "close":
      return {
        nextState: { status: "closed" },
        storeToClose: state.status === "ready" ? state.store : null,
      };
  }
}
