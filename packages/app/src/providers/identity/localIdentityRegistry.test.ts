import { expect, test } from "bun:test";
import {
  createIdentityKeyPackage,
  type IdentityKeyPackage,
} from "@tearleads/client-sdk";
import { testEngineIdentityKeys } from "../../../test/helpers/engine/testEngineIdentityKeys";
import { createTestIdentityRepository } from "../../../test/helpers/providers/identityTestFixtures";
import { hasOtherLocalIdentityNamespaceRegistries } from "./localIdentityPersistence";
import { LocalIdentityRepository } from "./localIdentityRegistry";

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

async function createRootPair() {
  const identityA = await createRootKeyPackage("2026-01-01T00:00:00.000Z");
  const identityB = await createRootKeyPackage("2026-01-02T00:00:00.000Z");
  return { identityA, identityB };
}

test("local identity registry retains multiple identities and active selection", async () => {
  const { memoryStorage, repository } = createTestIdentityRepository({
    namespace: "registry-test",
  });
  const { identityA, identityB } = await createRootPair();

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
  expect(memoryStorage?.values.get("identities")).not.toContain(
    identityA.signingFingerprint,
  );
});

test("removing one identity leaves the shared registry key usable by another", async () => {
  const { keyring, memoryStorage, repository, scope } =
    createTestIdentityRepository({ namespace: "registry-remove-test" });
  const { identityA, identityB } = await createRootPair();

  await repository.upsert(identityA);
  await repository.upsert(identityB);
  await repository.remove(identityA.signingFingerprint);

  expect(await repository.findKeyPackage(identityB.signingFingerprint)).toEqual(
    identityB,
  );
  expect(await keyring.loadSession(scope)).not.toBeNull();

  await repository.remove(identityB.signingFingerprint);
  expect(memoryStorage?.values.has("identities")).toBe(false);
  expect(await keyring.loadSession(scope)).toBeNull();
});

test("removing the active identity selects the first remaining identity", async () => {
  const { repository } = createTestIdentityRepository({
    namespace: "registry-active-fallback-test",
  });
  const { identityA, identityB } = await createRootPair();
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
  const { repository } = createTestIdentityRepository({
    namespace: "registry-v2-test",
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
  const { memoryStorage, repository } = createTestIdentityRepository({
    namespace: "registry-reject-test",
  });
  const { identityA, identityB } = await createRootPair();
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

  expect(memoryStorage?.values.has("identities")).toBe(false);
  expect((await repository.load()).identities).toEqual([]);
});

test("remove and upsert reject instead of erasing saved identities when the keyring session is locked or unavailable", async () => {
  const { keyring, memoryStorage, repository } = createTestIdentityRepository({
    namespace: "registry-locked-write-test",
  });
  const { identityA, identityB } = await createRootPair();
  const identityC = await createRootKeyPackage("2026-01-03T00:00:00.000Z");

  await repository.upsert(identityA);
  await repository.upsert(identityB);
  const savedEnvelope = memoryStorage?.values.get("identities");
  expect(savedEnvelope).toBeTruthy();

  const originalLoadSession = keyring.loadSession.bind(keyring);
  keyring.loadSession = async () => null;
  try {
    await expect(
      repository.remove(identityA.signingFingerprint),
    ).rejects.toThrow("locked or unavailable");
    expect(memoryStorage?.values.get("identities")).toBe(savedEnvelope);

    await expect(repository.upsert(identityC)).rejects.toThrow(
      "locked or unavailable",
    );
    expect(memoryStorage?.values.get("identities")).toBe(savedEnvelope);

    await expect(
      repository.setActive(identityA.signingFingerprint),
    ).rejects.toThrow("locked or unavailable");
  } finally {
    keyring.loadSession = originalLoadSession;
  }

  const loaded = await repository.load();
  expect(
    loaded.identities.map((identity) => identity.signingFingerprint),
  ).toEqual([identityA.signingFingerprint, identityB.signingFingerprint]);
});

test("remove distinguishes locked keyring from missing keyring manifest when envelope exists", async () => {
  const { keyring, memoryStorage, scope } = createTestIdentityRepository({
    namespace: "registry-lock-vs-missing-test",
  });
  if (!memoryStorage) throw new Error("Expected memory storage.");
  const { identityA } = await createRootPair();
  const makeRepo = (isLocked: boolean) =>
    new LocalIdentityRepository({
      identityKeys: testEngineIdentityKeys,
      isKeyringLocked: () => isLocked,
      keyring,
      scope,
      storage: memoryStorage,
      storageKey: "identities",
    });
  await makeRepo(false).upsert(identityA);
  const originalLoad = keyring.loadSession.bind(keyring);
  keyring.loadSession = async () => null;
  try {
    await expect(
      makeRepo(true).remove(identityA.signingFingerprint),
    ).rejects.toThrow("registry is locked; unlock");
    await expect(
      makeRepo(false).remove(identityA.signingFingerprint),
    ).rejects.toThrow("key is missing; use Reset Device");
  } finally {
    keyring.loadSession = originalLoad;
  }
});

test("hasOtherLocalIdentityNamespaceRegistries detects sibling namespaces without matching the current namespace", () => {
  const keys = ["tearleads.local-identity-registry:left", "other-key"];
  const fakeStorage: Pick<Storage, "key" | "length"> = {
    key: (index) => keys[index] ?? null,
    get length() {
      return keys.length;
    },
  };
  expect(hasOtherLocalIdentityNamespaceRegistries("left", fakeStorage)).toBe(
    false,
  );
  expect(hasOtherLocalIdentityNamespaceRegistries("right", fakeStorage)).toBe(
    true,
  );
  expect(hasOtherLocalIdentityNamespaceRegistries(null, fakeStorage)).toBe(
    true,
  );
});
