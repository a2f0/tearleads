import { db as defaultDb } from "@tearleads/api-shared/postgres";
import type { TestUser } from "@tearleads/test-utils";
import type { RegistrationRequest } from "@tearleads/validators/request";
import type { BlobObjectStore } from "../../src/adapters/blobObjectStore";
import { createSignedMemoryBlobObjectStore } from "../../src/adapters/signedMemoryBlobObjectStore";
import type { ApiServiceRuntime } from "../../src/services/runtime";
import { createRegistrationRequestBody } from "./api/submitRegistration";
import { API_TEST_IDENTITY_TRUST_DOMAIN } from "./policyProjection";

export function createServiceTestRuntime(
  db: ApiServiceRuntime["db"] = defaultDb,
  overrides: {
    readonly blobObjectStore?: BlobObjectStore;
  } = {},
): ApiServiceRuntime {
  const values = new Map<string, string>();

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
      get: async (key) => values.get(key) ?? null,
      getdel: async (key) => {
        const value = values.get(key) ?? null;
        values.delete(key);
        return value;
      },
      set: async (key, value) => {
        values.set(key, value);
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
