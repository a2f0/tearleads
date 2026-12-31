import { db as defaultDb } from "@tearleads/api-shared/postgres";
import type { TestUser } from "@tearleads/test-utils";
import type { RegistrationRequest } from "@tearleads/validators/request";
import type { BlobObjectStore } from "../../src/adapters/blobObjectStore";
import { createSignedMemoryBlobObjectStore } from "../../src/adapters/signedMemoryBlobObjectStore";
import type { ApiServiceRuntime } from "../../src/services/runtime";
import { createRegistrationRequestBody } from "./api/submitRegistration";
import { API_TEST_IDENTITY_TRUST_DOMAIN } from "./principals/policyProjection";

export function createServiceTestRuntime(
  db: ApiServiceRuntime["db"] = defaultDb,
  overrides: {
    readonly blobObjectStore?: BlobObjectStore;
  } = {},
): ApiServiceRuntime {
  const values = new Map<string, { expiresAt: number | null; value: string }>();
  const readLive = (key: string) => {
    const entry = values.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      values.delete(key);
      return null;
    }
    return entry;
  };

  return {
    identityTrustDomain: API_TEST_IDENTITY_TRUST_DOMAIN,
    blobObjectStore:
      overrides.blobObjectStore ?? createSignedMemoryBlobObjectStore(),
    db,
    documentSyncCursorHmacKey: "tearleads-test-document-sync-cursor-hmac-key",
    eventPublisher: {
      publish: async () => {},
    },
    keyValueStore: {
      del: async (key) => {
        values.delete(key);
      },
      get: async (key) => readLive(key)?.value ?? null,
      getdel: async (key) => {
        const value = readLive(key)?.value ?? null;
        values.delete(key);
        return value;
      },
      incrementWindow: async (key, windowSeconds) => {
        const entry = readLive(key);
        const current = entry ? Number.parseInt(entry.value, 10) : Number.NaN;
        if (
          entry &&
          /^\d+$/.test(entry.value) &&
          Number.isSafeInteger(current) &&
          entry.expiresAt !== null
        ) {
          const next = current + 1;
          entry.value = String(next);
          return next;
        }
        values.set(key, {
          expiresAt: Date.now() + windowSeconds * 1000,
          value: "1",
        });
        return 1;
      },
      set: async (key, value, ttlSeconds) => {
        values.set(key, {
          expiresAt:
            ttlSeconds === undefined ? null : Date.now() + ttlSeconds * 1000,
          value,
        });
      },
    },
    sessionTokenIssuer: {
      createSession: async () => ({
        sessionId: "test-session-id",
        token: "test-session",
      }),
      revokeSession: async () => true,
    },
  };
}

export function createFailingRuntime(
  onPublish?: (event: Record<string, unknown>) => void,
  db: ApiServiceRuntime["db"] = defaultDb,
): ApiServiceRuntime {
  return {
    ...createServiceTestRuntime(db),
    eventPublisher: {
      publish: async (event) => {
        onPublish?.(event);
        throw new Error("broker unavailable");
      },
    },
  };
}

export async function createRegistrationRequest(
  user: TestUser,
): Promise<RegistrationRequest> {
  return createRegistrationRequestBody(
    user.signing.signingPublicKey,
    user.signing.signingPrivateKey,
    user.kem.publicKey,
    {
      device: user.device,
      onGenesisStateHash: (stateHash) => {
        user.userDeviceStateHash = stateHash;
        user.userKeyEpoch = 1;
      },
      userId: user.userId || crypto.randomUUID(),
      userKeyEpochSecret: user.userKeyEpochSecret,
    },
  );
}

export function createRecordingDb(): {
  calls: ReadonlyMap<string, number>;
  db: ApiServiceRuntime["db"];
} {
  const calls = new Map<string, number>();
  const db = new Proxy(defaultDb, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);

      if (typeof property !== "string" || typeof value !== "function") {
        return value;
      }

      return (...args: unknown[]) => {
        calls.set(property, (calls.get(property) ?? 0) + 1);
        return Reflect.apply(value, target, args);
      };
    },
  }) as ApiServiceRuntime["db"];

  return { calls, db };
}
