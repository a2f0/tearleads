import { expect, test } from "bun:test";
import {
  deviceSignerName,
  KeyingVerificationError,
  toFingerprint,
} from "@tearleads/crypto";
import { DATABASE_TRANSACTION_BUSY_MESSAGE } from "@tearleads/sqlite-worker/types";
import { createTestTrustedUserIdentity } from "../../../test/helpers/data/trustedUserIdentity";
import { ProjectionDependencyUnavailableError } from "../../data/shared/dependencyUnavailable";
import { DatabaseUnavailableError } from "../../data/sqlite/availability/databaseUnavailable";
import type { DeviceSignerResolver } from "../../data/trustedUserIdentity";
import { resolveDocumentCreateAuthor } from "./author";
import { createDocumentWriterPublicKeyResolver } from "./writerKeys";

test("createDocumentWriterPublicKeyResolver uses a trusted signing identity", async () => {
  const signingPublicKey = Uint8Array.from([1, 2, 3, 4]);
  const signingFingerprint = await toFingerprint(signingPublicKey);
  const resolver = createDocumentWriterPublicKeyResolver({
    logPrefix: "Documents",
    runtime: {
      resolveTrustedUserIdentity: async (userId) =>
        createTestTrustedUserIdentity({
          signingKeyFingerprint: signingFingerprint,
          signingPublicKey,
          userId,
        }),
      util: { log: () => {} },
    },
    writerKeyLabel: "writer key",
  });

  const resolved = await resolver({
    writerDeviceId: "test-device",
    writerSigningKeyFingerprint: signingFingerprint,
    writerUserId: "user-1",
  });

  expect(resolved).toEqual(signingPublicKey);
});

test("createDocumentWriterPublicKeyResolver caches trusted writer keys", async () => {
  const signingPublicKey = Uint8Array.from([5, 6, 7, 8]);
  const signingFingerprint = await toFingerprint(signingPublicKey);
  let resolveCount = 0;
  const resolver = createDocumentWriterPublicKeyResolver({
    logPrefix: "Container documents",
    runtime: {
      resolveTrustedUserIdentity: async (userId) => {
        resolveCount += 1;
        return createTestTrustedUserIdentity({
          signingKeyFingerprint: signingFingerprint,
          signingPublicKey,
          userId,
        });
      },
      util: { log: () => {} },
    },
    writerKeyLabel: "metadata writer key",
  });
  const firstResolved = await resolver({
    writerDeviceId: "test-device",
    writerSigningKeyFingerprint: signingFingerprint,
    writerUserId: "user-1",
  });
  const secondResolved = await resolver({
    writerDeviceId: "test-device",
    writerSigningKeyFingerprint: signingFingerprint,
    writerUserId: "user-1",
  });

  expect(Array.from(firstResolved ?? [])).toEqual(Array.from(signingPublicKey));
  expect(Array.from(secondResolved ?? [])).toEqual(
    Array.from(signingPublicKey),
  );
  expect(resolveCount).toBe(1);
});

test("createDocumentWriterPublicKeyResolver logs a writer fingerprint mismatch", async () => {
  const responsePublicKey = Uint8Array.from([9, 10, 11, 12]);
  const responseFingerprint = await toFingerprint(responsePublicKey);
  const authorFingerprint = await toFingerprint(Uint8Array.from([13, 14]));
  const logs: string[] = [];
  const resolver = createDocumentWriterPublicKeyResolver({
    logPrefix: "Documents",
    runtime: {
      resolveTrustedUserIdentity: async (userId) =>
        createTestTrustedUserIdentity({
          signingKeyFingerprint: responseFingerprint,
          signingPublicKey: responsePublicKey,
          userId,
        }),
      util: { log: (message) => logs.push(message) },
    },
    writerKeyLabel: "writer key",
  });

  const resolved = await resolver({
    writerDeviceId: "test-device",
    writerSigningKeyFingerprint: authorFingerprint,
    writerUserId: "user-2",
  });

  expect(resolved).toBeNull();
  expect(logs).toEqual([
    "Documents: skipped writer key for user-2 because the signing fingerprint does not match the writer.",
  ]);
});

test("createDocumentWriterPublicKeyResolver preserves database-unavailable errors", async () => {
  // A vanished database must keep its type so sync lanes classify the run as
  // benign infrastructure loss; nulling it here would resurface downstream as a
  // generic "writer public key missing" failure that kills the lane.
  const unavailableError = new DatabaseUnavailableError(
    "Trusted user identity resolution requires a ready SQLite trust store",
  );
  const logs: string[] = [];
  const resolver = createDocumentWriterPublicKeyResolver({
    logPrefix: "Documents",
    runtime: {
      resolveTrustedUserIdentity: async () => {
        throw unavailableError;
      },
      util: { log: (message) => logs.push(message) },
    },
    writerKeyLabel: "writer key",
  });

  await expect(
    resolver({
      writerDeviceId: "test-device",
      writerSigningKeyFingerprint: "fingerprint",
      writerUserId: "user-2",
    }),
  ).rejects.toBe(unavailableError);
  expect(logs).toEqual([]);
});

test("createDocumentWriterPublicKeyResolver preserves identity integrity errors", async () => {
  const integrityError = new KeyingVerificationError(
    "equivocation",
    "identity changed",
  );
  const resolver = createDocumentWriterPublicKeyResolver({
    logPrefix: "Documents",
    runtime: {
      resolveTrustedUserIdentity: async () => {
        throw integrityError;
      },
      util: { log: () => {} },
    },
    writerKeyLabel: "writer key",
  });

  await expect(
    resolver({
      writerDeviceId: "test-device",
      writerSigningKeyFingerprint: "fingerprint",
      writerUserId: "user-2",
    }),
  ).rejects.toBe(integrityError);
});

test("createDocumentWriterPublicKeyResolver preserves a busy refusal and does not cache it", async () => {
  // Another tab's transaction held the trust store's read off. Nulling it would
  // reject the writer's material as "writer public key missing".
  const busyError = new Error("Failed query: SELECT pins", {
    cause: new Error(DATABASE_TRANSACTION_BUSY_MESSAGE),
  });
  let attempts = 0;
  const resolver = createDocumentWriterPublicKeyResolver({
    logPrefix: "Documents",
    runtime: {
      resolveTrustedUserIdentity: async () => {
        attempts += 1;
        throw busyError;
      },
      util: { log: () => {} },
    },
    writerKeyLabel: "writer key",
  });
  const request = {
    writerDeviceId: "test-device",
    writerSigningKeyFingerprint: "fingerprint",
    writerUserId: "user-2",
  };

  await expect(resolver(request)).rejects.toBe(busyError);
  await expect(resolver(request)).rejects.toBe(busyError);
  expect(attempts).toBe(2);
});

test("a header under a device name resolves that device's key", async () => {
  const deviceId = "11111111-1111-4111-8111-111111111111";
  const stateHash = "c".repeat(64);
  const identity = createTestTrustedUserIdentity({
    signingKeyFingerprint: "root-fingerprint",
    signingPublicKey: new Uint8Array([1]),
    userId: "user-2",
  });
  const deviceKey = new Uint8Array([9]);
  const asked: unknown[] = [];
  const header = {
    writerDeviceId: deviceSignerName({ deviceId, stateHash }),
    writerSigningKeyFingerprint: "device-fingerprint",
    writerUserId: "user-2",
  };
  const resolverWith = (deviceSigner: DeviceSignerResolver | undefined) =>
    createDocumentWriterPublicKeyResolver({
      logPrefix: "Documents",
      runtime: {
        resolveTrustedUserIdentity: Object.assign(
          async () => identity,
          deviceSigner ? { deviceSigner } : {},
        ),
        util: { log: () => undefined },
      },
      writerKeyLabel: "writer key",
    });

  // The device's fingerprint is not the root's, and that is not a mismatch.
  await expect(
    resolverWith(async (...input) => {
      asked.push(input);
      return deviceKey;
    })(header),
  ).resolves.toBe(deviceKey);
  expect(asked).toEqual([
    [
      identity,
      { deviceId, signingKeyFingerprint: "device-fingerprint", stateHash },
    ],
  ]);

  // A chain's refusal is the header's, and so is having no chain reader.
  const refused = new KeyingVerificationError("unauthorized", "not active");
  await expect(
    resolverWith(async () => {
      throw refused;
    })(header),
  ).rejects.toBe(refused);
  await expect(resolverWith(undefined)(header)).rejects.toBeInstanceOf(
    KeyingVerificationError,
  );
  // A chain that could not be read fails the pass, so it runs again: a null
  // here would reject the header for good.
  await expect(
    resolverWith(async () => {
      throw new ProjectionDependencyUnavailableError("offline");
    })(header),
  ).rejects.toBeInstanceOf(ProjectionDependencyUnavailableError);
});

test("root-signed headers share one lookup whatever they are named", async () => {
  const signingPublicKey = Uint8Array.from([1, 2, 3, 4]);
  const fingerprint = await toFingerprint(signingPublicKey);
  let lookups = 0;
  const resolver = createDocumentWriterPublicKeyResolver({
    logPrefix: "Documents",
    runtime: {
      resolveTrustedUserIdentity: async () => {
        lookups += 1;
        return createTestTrustedUserIdentity({
          signingKeyFingerprint: fingerprint,
          signingPublicKey,
          userId: "user-2",
        });
      },
      util: { log: () => undefined },
    },
    writerKeyLabel: "writer key",
  });
  for (const writerDeviceId of ["laptop", "phone", "anything-else"]) {
    await expect(
      resolver({
        writerDeviceId,
        writerSigningKeyFingerprint: fingerprint,
        writerUserId: "user-2",
      }),
    ).resolves.toEqual(signingPublicKey);
  }
  expect(lookups).toBe(1);
});

const rootKey = new Uint8Array([1]);
const authorRuntime = {
  auth: { organizationId: "org-1", userId: "user-1" },
  crypto: {
    signingFingerprint: "a".repeat(64),
    signingKeyPair: { signingPrivateKey: rootKey },
  },
};

test("an install with no device key signs with the root key", () => {
  expect(resolveDocumentCreateAuthor(authorRuntime)).toEqual({
    organizationId: "org-1",
    signerDeviceId: `signing-key:${"a".repeat(64)}`,
    signerKeyFingerprint: "a".repeat(64),
    signerPrivateKey: rootKey,
    signerUserId: "user-1",
  });
});

test("an enrolled install signs with its device key under its device name", () => {
  const artifactSigner = {
    deviceName: `device:11111111-1111-4111-8111-111111111111:${"c".repeat(64)}`,
    fingerprint: "d".repeat(64),
    privateKey: new Uint8Array([2]),
  };
  expect(
    resolveDocumentCreateAuthor({
      ...authorRuntime,
      crypto: { ...authorRuntime.crypto, artifactSigner },
    }),
  ).toEqual({
    organizationId: "org-1",
    signerDeviceId: artifactSigner.deviceName,
    signerKeyFingerprint: artifactSigner.fingerprint,
    signerPrivateKey: artifactSigner.privateKey,
    signerUserId: "user-1",
  });
});

test("nobody signs without a session and the root identity", () => {
  expect(
    resolveDocumentCreateAuthor({
      ...authorRuntime,
      auth: { userId: "user-1" },
    }),
  ).toBeNull();
  expect(
    resolveDocumentCreateAuthor({ ...authorRuntime, crypto: {} }),
  ).toBeNull();
});
