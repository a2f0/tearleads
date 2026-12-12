import { expect, test } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import {
  computeUserDeviceStateHash,
  openUserDeviceDescriptor,
  type UserDeviceDescriptor,
  type UserDeviceStateBundle,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { failure } from "../../../test/helpers/client/deviceEnrollmentFixtures";
import {
  quietLogger,
  setGeneratedIdentity,
} from "../../../test/helpers/data/clientTestSupport";
import { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
import { loadUserDeviceEnrollment } from "../../data/trustedUserIdentity";
import { Tearleads } from "../../Tearleads";

const apiBaseUrl = "https://api.example.test";
const userId = "22222222-2222-4222-8222-222222222222";

/**
 * A client whose first sign-in finds no chain, so enrollment writes the
 * genesis that adds this install. Commits are refused while `refusing` holds.
 */
async function signInClient(
  name: string,
  deviceDescriptor: UserDeviceDescriptor | undefined,
) {
  const sqlite = await createTestExecSql(name);
  const sdk = new Tearleads({
    apiBaseUrl,
    blobStoreFactory: () => createMemoryBlobStore(),
    database: { execSql: sqlite.execSql, id: name },
    deviceDescriptor,
    logger: quietLogger,
  });
  const api = Reflect.get(sdk, "apiClient") as ApiClient;
  const committed: UserDeviceStateBundle[] = [];
  const server = { refusing: false };
  api.authenticate = async () => ({
    authenticated: true,
    isRoot: false,
    organizationId: "org",
    rootContainerId: null,
    token: `token-${crypto.randomUUID()}`,
    userId,
    wsTicket: "ticket",
  });
  api.getUserDeviceChainResult = async () => ({
    data: { head: null, links: [] },
    ok: true,
  });
  api.commitUserDeviceStateResult = async (bundle) => {
    if (server.refusing) return failure(503);
    committed.push(bundle);
    const stateHash = await computeUserDeviceStateHash(bundle.link.state);
    return { data: { head: { stateHash, userId, version: 1 } }, ok: true };
  };
  await setGeneratedIdentity(sdk.identity);

  /** The descriptor the committed entry seals, opened with its key epoch. */
  const committedDescriptor = async () => {
    const device = committed.at(-1)?.link.state.devices[0];
    if (!device) throw new Error("expected a committed device");
    if (device.encryptedDescriptor === null) return null;
    const enrollment = await loadUserDeviceEnrollment(sqlite.execSql, {
      identityTrustDomain: apiBaseUrl,
      userId,
    });
    // A pending row already holds the key epoch the commit sealed under.
    const secret =
      enrollment && enrollment.status !== "removed"
        ? enrollment.keyEpochSecrets[0]
        : null;
    if (!secret) throw new Error("expected the install to hold its keys");
    return openUserDeviceDescriptor({
      deviceId: device.deviceId,
      encryptedDescriptor: device.encryptedDescriptor,
      secret,
      userId,
    });
  };
  return {
    committed,
    committedDescriptor,
    sdk,
    server,
    close: () => {
      sdk.dispose();
      sqlite.close();
    },
  };
}

test("a sign-in that adds the install seals the host's descriptor, trimmed", async () => {
  const client = await signInClient("enrollment-descriptor", {
    os: "  macOS  ",
    platform: "cli",
  });
  try {
    await expect(client.sdk.session.login()).resolves.toBe(true);
    expect(client.committed).toHaveLength(1);
    expect(await client.committedDescriptor()).toEqual({
      os: "macOS",
      platform: "cli",
    });
  } finally {
    client.close();
  }
});

test("a sign-in without a host descriptor adds the install with none", async () => {
  const client = await signInClient("enrollment-no-descriptor", undefined);
  try {
    await expect(client.sdk.session.login()).resolves.toBe(true);
    expect(client.committed).toHaveLength(1);
    expect(await client.committedDescriptor()).toBeNull();
  } finally {
    client.close();
  }
});

test("an enrollment the sign-in deferred seals the descriptor when retried", async () => {
  const client = await signInClient("enrollment-descriptor-retry", {
    os: "Linux",
    platform: "cli",
  });
  try {
    client.server.refusing = true;
    await expect(client.sdk.session.login()).resolves.toBe(true);
    expect(client.committed).toEqual([]);

    client.server.refusing = false;
    // Coming back online retries the enrollment the sign-in deferred.
    client.sdk.network.setOnline(false);
    client.sdk.network.setOnline(true);
    const deadline = Date.now() + 5_000;
    while (client.committed.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(client.committed).toHaveLength(1);
    expect(await client.committedDescriptor()).toEqual({
      os: "Linux",
      platform: "cli",
    });
  } finally {
    client.close();
  }
});

test("the constructor refuses a descriptor it could not seal", () => {
  expect(
    () =>
      new Tearleads({
        apiBaseUrl,
        deviceDescriptor: { os: "x".repeat(65), platform: "cli" },
        logger: quietLogger,
      }),
  ).toThrow(
    new RangeError("Device operating system must be at most 64 UTF-8 bytes."),
  );
});
