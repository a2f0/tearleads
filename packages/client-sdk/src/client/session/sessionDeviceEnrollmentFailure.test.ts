import { expect, test } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  generateUserDeviceKeys,
  KeyingVerificationError,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  quietLogger,
  setGeneratedIdentity,
} from "../../../test/helpers/data/clientTestSupport";
import { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
import { Tearleads } from "../../Tearleads";

const userId = "11111111-1111-4111-8111-111111111111";

/** A well-formed genesis for `userId`, signed by somebody else's root. */
async function foreignGenesis() {
  const signing = generateSigningSeedAndKeyPair();
  const device = generateUserDeviceKeys();
  const authored = await authorUserDeviceState({
    identity: {
      userId,
      rootSigningPublicKey: signing.signingPublicKey,
      rootRecoveryPublicKey: generateKemSeedAndKeyPair().publicKey,
    },
    progress: null,
    addDevices: [
      {
        deviceId: device.deviceId,
        signingPublicKey: device.signingKeyPair.signingPublicKey,
        encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
        label: null,
      },
    ],
    removeDeviceIds: [],
    keyEpochSecrets: [createUserKeyEpochSecret()],
    signer: { kind: "root", signingPrivateKey: signing.signingPrivateKey },
    signedAt: new Date().toISOString(),
  });
  return authored.bundle.link;
}

test("a device chain that fails verification is reported and does not fail the sign-in", async () => {
  const sqlite = await createTestExecSql("enrollment-failure");
  const errors: unknown[] = [];
  const sdk = new Tearleads({
    apiBaseUrl: "https://api.example.test",
    database: { execSql: sqlite.execSql, id: "enrollment-failure" },
    blobStoreFactory: () => createMemoryBlobStore(),
    logger: {
      ...quietLogger,
      logError: (message, cause) => errors.push([message, cause]),
    },
  });
  const api = Reflect.get(sdk, "apiClient") as ApiClient;
  const link = await foreignGenesis();
  api.authenticate = async () => ({
    userId,
    organizationId: "org",
    rootContainerId: null,
    token: "token",
    wsTicket: "ticket",
    authenticated: true,
    isRoot: false,
  });
  api.getUserDeviceChainResult = async () => ({
    ok: true,
    data: {
      head: { userId, version: 1, stateHash: "a".repeat(64) },
      links: [link],
    },
  });
  try {
    await setGeneratedIdentity(sdk.identity);
    await expect(sdk.session.login()).resolves.toBe(true);

    expect(sdk.session.isAuthenticated).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toEqual([
      "Device enrollment failed",
      expect.any(KeyingVerificationError),
    ]);
    expect(
      await sqlite.execSql("SELECT device_id FROM user_device_enrollments"),
    ).toEqual([]);
  } finally {
    sdk.dispose();
    sqlite.close();
  }
});
