import { afterEach, expect, test } from "bun:test";
import type {
  BlobBytes,
  LocalKeyPurpose,
  LocalKeyring,
  LocalKeyringScope,
  LocalKeyringSession,
} from "@tearleads/client-sdk";
import { installFakeOpfs } from "@tearleads/test-utils";
import { cleanup } from "@testing-library/react";
import { renderTearleadsProvider } from "../../../test/helpers/providers/renderTearleadsProvider";
import { SYNC_MODE_STORAGE_KEY } from "../sync-mode/syncModePreference";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

const TEXT_ENCODER = new TextEncoder();

function blobBytes(value: string): BlobBytes {
  return TEXT_ENCODER.encode(value);
}

function localKeyForPurpose(purpose: LocalKeyPurpose): BlobBytes {
  const purposeBytes = TEXT_ENCODER.encode(purpose);
  if (purposeBytes.byteLength === 0) {
    throw new Error("Expected non-empty local key purpose.");
  }

  const key = new Uint8Array(32);
  for (let index = 0; index < key.byteLength; index += 1) {
    const purposeByte = purposeBytes[index % purposeBytes.byteLength] ?? 0;
    key[index] = purposeByte ^ index;
  }
  return key;
}

function createSerialTestLocalKeyring(observedEvents: string[]): LocalKeyring {
  let activeSession = false;
  return {
    close() {
      activeSession = false;
    },
    async deleteSession() {
      activeSession = false;
    },
    async getOrCreateSession(scope) {
      if (activeSession) {
        throw new Error("Concurrent local keyring session");
      }

      activeSession = true;
      observedEvents.push(`scope:${scope.namespace}`);
      return createTestLocalKeyringSession(scope, observedEvents, () => {
        activeSession = false;
      });
    },
    async loadSession() {
      return null;
    },
  };
}

function createTestLocalKeyringSession(
  scope: LocalKeyringScope,
  observedEvents: string[],
  onDispose: () => void,
): LocalKeyringSession {
  let disposed = false;
  const normalizedScope = {
    accountId: scope.accountId ?? null,
    namespace: scope.namespace,
    signingFingerprint: scope.signingFingerprint ?? null,
  };

  return {
    blobStoreKey: localKeyForPurpose("blob-store"),
    identityPersistenceKey: localKeyForPurpose("identity-persistence"),
    manifest: { scope: normalizedScope } as LocalKeyringSession["manifest"],
    scope: normalizedScope,
    sqliteKey: "sqlite-key",
    async deriveKey(purpose) {
      if (disposed) {
        throw new Error("Local keyring session has been disposed.");
      }

      observedEvents.push(`purpose:${purpose}`);
      await Promise.resolve();
      return localKeyForPurpose(purpose);
    },
    dispose() {
      if (disposed) {
        return;
      }

      disposed = true;
      observedEvents.push("dispose");
      onDispose();
    },
  };
}

test("applies a persisted local-only preference before the first runtime input", () => {
  globalThis.localStorage.setItem(SYNC_MODE_STORAGE_KEY, "local-only");
  const { tearleads } = renderTearleadsProvider();

  // Set at construction, so there is no first-render window where the SDK still
  // reports online (which would let the reconciler/upload paths run).
  expect(tearleads.session.syncEnabled).toBe(false);
  expect(tearleads.runtime.input().state.online).toBe(false);
});

test("derives local keyring blob store keys by namespace without overlapping sessions", async () => {
  const opfs = installFakeOpfs();
  const observedEvents: string[] = [];

  try {
    const { tearleads } = renderTearleadsProvider({
      createLocalKeyring: () => createSerialTestLocalKeyring(observedEvents),
      localIdentityNamespace: "test-app",
    });

    tearleads.blobs.useIdentityNamespace("identity-a");
    const identityAStore = tearleads.blobs.store;
    tearleads.blobs.useIdentityNamespace("identity-b");
    const identityBStore = tearleads.blobs.store;

    await Promise.all([
      identityAStore.writeBytes("attachment-1", blobBytes("identity a")),
      identityBStore.writeBytes("attachment-1", blobBytes("identity b")),
    ]);

    await expect(identityAStore.readBytes("attachment-1")).resolves.toEqual(
      blobBytes("identity a"),
    );
    await expect(identityBStore.readBytes("attachment-1")).resolves.toEqual(
      blobBytes("identity b"),
    );
    expect(observedEvents).toEqual([
      "scope:tearleads.blob-store",
      "purpose:blob-store:identity-a",
      "dispose",
      "scope:tearleads.blob-store",
      "purpose:blob-store:identity-b",
      "dispose",
    ]);
  } finally {
    opfs.restore();
  }
});
