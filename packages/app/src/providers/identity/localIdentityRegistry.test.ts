import { expect, test } from "bun:test";
import {
  createIdentityKeyPackage,
  type IdentityKeyPackage,
} from "@tearleads/client-sdk";
import { createSharedMemoryLocalKeyringFactory } from "../../../test/helpers/sharedMemoryLocalKeyring";
import { testEngineIdentityKeys } from "../../../test/helpers/testEngineIdentityKeys";
import { localIdentityScope } from "../local-keyring/localKeyringScopes";
import {
  LocalIdentityRepository,
  type LocalIdentityStorage,
} from "./localIdentityRegistry";

async function createRootKeyPackage(
  createdAt: string,
): Promise<Extract<IdentityKeyPackage, { version: 1 }>> {
  const generated = await testEngineIdentityKeys.create();
  const keyPackage = await createIdentityKeyPackage(generated);
  if (keyPackage.version !== 1) {
    throw new Error("Expected a version 1 key package.");
  }
  return { ...keyPackage, createdAt };
}

async function createDeviceBackedKeyPackage(
  createdAt: string,
): Promise<Extract<IdentityKeyPackage, { version: 2 }>> {
  const generated = await testEngineIdentityKeys.create();
  const keyPackage = await createIdentityKeyPackage({
    encapsulationKeyPair: null,
    rootIdentity: {
      encapsulationPublicKey: generated.encapsulationKeyPair.publicKey,
      signingFingerprint: generated.signingFingerprint,
      signingPublicKey: generated.signingKeyPair.signingPublicKey,
    },
    signingFingerprint: generated.signingFingerprint,
    signingKeyPair: null,
  });
  if (keyPackage.version !== 2) {
    throw new Error("Expected a version 2 key package.");
  }
  return { ...keyPackage, createdAt };
}

function createMemoryStorage(): LocalIdentityStorage & {
  readonly values: Map<string, string>;
} {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    removeItem: (key) => {
      values.delete(key);
    },
    setItem: (key, value) => {
      values.set(key, value);
    },
    values,
  };
}

test("local identity registry retains multiple identities and active selection", async () => {
  const storage = createMemoryStorage();
  const repository = new LocalIdentityRepository({
    checkPackage: testEngineIdentityKeys.checkPackage,
    keyring: createSharedMemoryLocalKeyringFactory()(),
    scope: localIdentityScope("registry-test"),
    storage,
    storageKey: "identities",
  });
  const identityA = await createRootKeyPackage("2026-01-01T00:00:00.000Z");
  const identityB = await createRootKeyPackage("2026-01-02T00:00:00.000Z");

  await repository.upsert(identityA);
  await repository.upsert(identityB);
  await repository.setActive(identityA.signingFingerprint);

  const loaded = await repository.load();
  expect(loaded.activeSigningFingerprint).toBe(identityA.signingFingerprint);
  expect(loaded.activeKeyPackage).toEqual(identityA);
  expect(loaded.identities).toEqual([
    {
      addedAt: identityA.createdAt,
      signingFingerprint: identityA.signingFingerprint,
    },
    {
      addedAt: identityB.createdAt,
      signingFingerprint: identityB.signingFingerprint,
    },
  ]);
  expect(storage.values.get("identities")).not.toContain(
    identityA.signingFingerprint,
  );
});

test("removing one identity leaves the shared registry key usable by another", async () => {
  const storage = createMemoryStorage();
  const keyring = createSharedMemoryLocalKeyringFactory()();
  const scope = localIdentityScope("registry-remove-test");
  const repository = new LocalIdentityRepository({
    checkPackage: testEngineIdentityKeys.checkPackage,
    keyring,
    scope,
    storage,
    storageKey: "identities",
  });
  const identityA = await createRootKeyPackage("2026-01-01T00:00:00.000Z");
  const identityB = await createRootKeyPackage("2026-01-02T00:00:00.000Z");

  await repository.upsert(identityA);
  await repository.upsert(identityB);
  await repository.remove(identityA.signingFingerprint);

  expect(await repository.findKeyPackage(identityB.signingFingerprint)).toEqual(
    identityB,
  );
  expect(await keyring.loadSession(scope)).not.toBeNull();

  await repository.remove(identityB.signingFingerprint);
  expect(storage.values.has("identities")).toBe(false);
  expect(await keyring.loadSession(scope)).toBeNull();
});

test("removing the active identity selects the first remaining identity", async () => {
  const repository = new LocalIdentityRepository({
    checkPackage: testEngineIdentityKeys.checkPackage,
    keyring: createSharedMemoryLocalKeyringFactory()(),
    scope: localIdentityScope("registry-active-fallback-test"),
    storage: createMemoryStorage(),
    storageKey: "identities",
  });
  const identityA = await createRootKeyPackage("2026-01-01T00:00:00.000Z");
  const identityB = await createRootKeyPackage("2026-01-02T00:00:00.000Z");
  const identityC = await createRootKeyPackage("2026-01-03T00:00:00.000Z");

  await repository.upsert(identityA);
  await repository.upsert(identityB);
  await repository.upsert(identityC);
  await repository.remove(identityC.signingFingerprint);

  const loaded = await repository.load();
  expect(loaded.activeSigningFingerprint).toBe(identityA.signingFingerprint);
  expect(loaded.activeKeyPackage).toEqual(identityA);
  expect(
    loaded.identities.map((identity) => identity.signingFingerprint),
  ).toEqual([identityA.signingFingerprint, identityB.signingFingerprint]);
});

test("local identity registry persists and parses version 2 device-backed packages", async () => {
  const repository = new LocalIdentityRepository({
    checkPackage: testEngineIdentityKeys.checkPackage,
    keyring: createSharedMemoryLocalKeyringFactory()(),
    scope: localIdentityScope("registry-v2-test"),
    storage: createMemoryStorage(),
    storageKey: "identities",
  });
  const deviceBacked = await createDeviceBackedKeyPackage(
    "2026-12-04T06:00:00.000Z",
  );
  await repository.upsert(deviceBacked);
  const loaded = await repository.load();
  expect(loaded.activeSigningFingerprint).toBe(deviceBacked.signingFingerprint);
  expect(loaded.activeKeyPackage).toEqual(deviceBacked);
});

test("local identity registry refuses to save mismatched keys or phrases", async () => {
  const storage = createMemoryStorage();
  const repository = new LocalIdentityRepository({
    checkPackage: testEngineIdentityKeys.checkPackage,
    keyring: createSharedMemoryLocalKeyringFactory()(),
    scope: localIdentityScope("registry-reject-test"),
    storage,
    storageKey: "identities",
  });
  const identityA = await createRootKeyPackage("2026-01-01T00:00:00.000Z");
  const identityB = await createRootKeyPackage("2026-01-02T00:00:00.000Z");
  const deviceBacked = await createDeviceBackedKeyPackage(
    "2026-01-03T00:00:00.000Z",
  );

  // Mismatched recovery (encapsulation) secret key must be refused before saving.
  await expect(
    repository.upsert({
      ...identityA,
      encapsulationKeyPair: {
        publicKey: identityA.encapsulationKeyPair.publicKey,
        secretKey: identityB.encapsulationKeyPair.secretKey,
      },
    }),
  ).rejects.toThrow("encapsulation secret key does not match the public key");

  await expect(
    repository.upsert({
      ...identityA,
      signingKeyPair: {
        signingPrivateKey: identityB.signingKeyPair.signingPrivateKey,
        signingPublicKey: identityA.signingKeyPair.signingPublicKey,
      },
    }),
  ).rejects.toThrow("signing private key does not match the public key");

  await expect(
    repository.upsert({
      ...identityA,
      seedPhrase: identityB.seedPhrase,
    }),
  ).rejects.toThrow("seed phrase does not match the key pairs");

  await expect(
    repository.upsert({
      ...deviceBacked,
      signingFingerprint: identityA.signingFingerprint,
    }),
  ).rejects.toThrow("signing fingerprint does not match the public key");

  expect(storage.values.has("identities")).toBe(false);
  expect((await repository.load()).identities).toEqual([]);
});
