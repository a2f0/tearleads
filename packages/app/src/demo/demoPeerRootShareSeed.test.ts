import { expect, test } from "bun:test";
import { DATABASE_BUSY_RUN_LIMIT } from "@tearleads/client-sdk/sqlite";
import { KeyingVerificationError } from "@tearleads/crypto";
import { DATABASE_TRANSACTION_BUSY_MESSAGE } from "@tearleads/sqlite-worker/types";
import {
  attemptPeerRootShareSeed,
  hasDirectUserGrant,
  hasReadyPersonalRootContainer,
  type PeerRootShareSeedActions,
  shouldAttemptRootShareSeed,
} from "./demoPeerRootShareSeed";

function remoteGrants(
  grants: ReadonlyArray<{
    readonly accessLevel: "read" | "write" | "admin";
    readonly subjectId: string;
    readonly subjectType: "group" | "user";
  }>,
) {
  return {
    remoteInfo: {
      grants,
    },
  };
}

test("shouldAttemptRootShareSeed only permits Peer 1 in its hydrated personal org after roster settlement", () => {
  const readyGate = {
    canWrite: true,
    isAuthenticated: true,
    isPersonalOrganization: true,
    peerUserId: "peer-2",
    rootContainerId: "root-1",
    rootReady: true,
    rosterSettled: true,
    side: "left" as const,
  };
  expect(shouldAttemptRootShareSeed(readyGate)).toBe(true);
  expect(shouldAttemptRootShareSeed({ ...readyGate, side: "right" })).toBe(
    false,
  );
  expect(shouldAttemptRootShareSeed({ ...readyGate, canWrite: false })).toBe(
    false,
  );
  expect(
    shouldAttemptRootShareSeed({ ...readyGate, isAuthenticated: false }),
  ).toBe(false);
  expect(
    shouldAttemptRootShareSeed({
      ...readyGate,
      isPersonalOrganization: false,
    }),
  ).toBe(false);
  expect(
    shouldAttemptRootShareSeed({ ...readyGate, rosterSettled: false }),
  ).toBe(false);
  expect(shouldAttemptRootShareSeed({ ...readyGate, rootReady: false })).toBe(
    false,
  );
  for (const blank of [null, "", "   "]) {
    expect(
      shouldAttemptRootShareSeed({ ...readyGate, peerUserId: blank }),
    ).toBe(false);
    expect(
      shouldAttemptRootShareSeed({ ...readyGate, rootContainerId: blank }),
    ).toBe(false);
  }
});

test("hasReadyPersonalRootContainer requires a ready store with a remote-backed personal root node", () => {
  const validNode = {
    id: "root-1",
    metadataDocumentId: "meta-1",
    organizationId: "org-1",
    parentId: null,
  };
  expect(
    hasReadyPersonalRootContainer({
      nodes: [validNode],
      organizationId: "org-1",
      ready: true,
      rootContainerId: "root-1",
    }),
  ).toBe(true);
  expect(
    hasReadyPersonalRootContainer({
      nodes: [validNode],
      organizationId: "org-1",
      ready: false,
      rootContainerId: "root-1",
    }),
  ).toBe(false);
  expect(
    hasReadyPersonalRootContainer({
      nodes: [{ ...validNode, metadataDocumentId: null }],
      organizationId: "org-1",
      ready: true,
      rootContainerId: "root-1",
    }),
  ).toBe(false);
  expect(
    hasReadyPersonalRootContainer({
      nodes: [{ ...validNode, organizationId: "other-org" }],
      organizationId: "org-1",
      ready: true,
      rootContainerId: "root-1",
    }),
  ).toBe(false);
  expect(
    hasReadyPersonalRootContainer({
      nodes: [{ ...validNode, parentId: "parent-1" }],
      organizationId: "org-1",
      ready: true,
      rootContainerId: "root-1",
    }),
  ).toBe(false);
});

test("hasDirectUserGrant matches any direct user grant level and ignores groups or other users", () => {
  expect(
    hasDirectUserGrant(
      [
        { subjectId: "group-1", subjectType: "group" },
        { subjectId: "other-user", subjectType: "user" },
      ],
      "peer-2",
    ),
  ).toBe(false);
  expect(
    hasDirectUserGrant(
      [{ subjectId: "peer-2", subjectType: "user" }],
      "peer-2",
    ),
  ).toBe(true);
});

test("attemptPeerRootShareSeed grants read access when missing and never downgrades existing grants", async () => {
  const shareCalls: Array<readonly [string, string, string]> = [];
  const actions: PeerRootShareSeedActions = {
    loadContainerInfo: async () =>
      remoteGrants([
        { accessLevel: "admin", subjectId: "admins", subjectType: "group" },
      ]),
    shareWithUser: async (containerId, userId, accessLevel) => {
      shareCalls.push([containerId, userId, accessLevel]);
      return true;
    },
  };

  await expect(
    attemptPeerRootShareSeed(actions, "root-1", "peer-2", {
      log: () => undefined,
      logError: () => undefined,
    }),
  ).resolves.toBe("settled");
  expect(shareCalls).toEqual([["root-1", "peer-2", "read"]]);

  for (const accessLevel of ["read", "write", "admin"] as const) {
    let shares = 0;
    await expect(
      attemptPeerRootShareSeed(
        {
          loadContainerInfo: async () =>
            remoteGrants([
              { accessLevel, subjectId: "peer-2", subjectType: "user" },
            ]),
          shareWithUser: async () => {
            shares += 1;
            return true;
          },
        },
        "root-1",
        "peer-2",
        { log: () => undefined, logError: () => undefined },
      ),
    ).resolves.toBe("settled");
    expect(shares).toBe(0);
  }
});

test("attemptPeerRootShareSeed retries ordinary and busy failures, preserves integrity errors, and honors isCurrent", async () => {
  const transient = new Error("projection not ready");
  const integrity = new KeyingVerificationError(
    "equivocation",
    "peer key mismatch",
  );
  const logged: unknown[] = [];
  const busyLogs: string[] = [];

  await expect(
    attemptPeerRootShareSeed(
      {
        loadContainerInfo: async () => ({ remoteInfo: null }),
        shareWithUser: async () => true,
      },
      "root-1",
      "peer-2",
      { log: () => undefined, logError: () => undefined },
    ),
  ).resolves.toBe("unsettled");

  await expect(
    attemptPeerRootShareSeed(
      {
        loadContainerInfo: async () => {
          throw transient;
        },
        shareWithUser: async () => true,
      },
      "root-1",
      "peer-2",
      { log: () => undefined, logError: (_m, error) => logged.push(error) },
    ),
  ).resolves.toBe("unsettled");
  expect(logged).toEqual([transient]);

  await expect(
    attemptPeerRootShareSeed(
      {
        loadContainerInfo: async () => {
          throw integrity;
        },
        shareWithUser: async () => true,
      },
      "root-1",
      "peer-2",
      { log: () => undefined, logError: (_m, error) => logged.push(error) },
    ),
  ).rejects.toBe(integrity);
  expect(logged).toEqual([transient]);

  let busyLoads = 0;
  await expect(
    attemptPeerRootShareSeed(
      {
        loadContainerInfo: async () => {
          busyLoads += 1;
          throw new Error(DATABASE_TRANSACTION_BUSY_MESSAGE);
        },
        shareWithUser: async () => true,
      },
      "root-1",
      "peer-2",
      {
        log: (message) => busyLogs.push(message),
        logError: (_m, error) => logged.push(error),
      },
    ),
  ).resolves.toBe("busy");
  expect(busyLoads).toBe(DATABASE_BUSY_RUN_LIMIT);
  expect(busyLogs).toHaveLength(1);

  let current = true;
  let shareCalls = 0;
  await expect(
    attemptPeerRootShareSeed(
      {
        loadContainerInfo: async () => {
          current = false;
          return remoteGrants([]);
        },
        shareWithUser: async () => {
          shareCalls += 1;
          return true;
        },
      },
      "root-1",
      "peer-2",
      { log: () => undefined, logError: () => undefined },
      () => current,
    ),
  ).resolves.toBe("unsettled");
  expect(shareCalls).toBe(0);
});
