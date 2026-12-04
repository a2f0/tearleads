import { expect, test } from "bun:test";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { ProjectionDependencyUnavailableError } from "../../data/shared/dependencyUnavailable";
import { createDomainScope } from "../../data/shared/domainScope";
import { PrincipalPolicyService } from "../../workflows/principals/principalPolicyService";
import type { InternalRuntime } from "../runtime/workflowRuntime";
import {
  rotateStaleSharedOrganizationGroups,
  scheduleSharedOrganizationEpochRotation,
} from "./sharedGroupEpochRotation";

function createStubRuntime(overrides?: {
  readonly defaultOrganizationId?: string | null;
  readonly isAuthenticated?: boolean;
  readonly online?: boolean;
  readonly dbStatus?: "ready" | "initializing";
  readonly withDeviceChain?: boolean;
  readonly organizationId?: string | null;
}) {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const domainScope = createDomainScope();
  const logged: Array<{ message: string | Error; cause: unknown }> = [];
  const principalPolicies = new PrincipalPolicyService({
    apiClient: {
      getPrincipalPolicyPages: async () => {
        throw new Error("simulated network failure");
      },
    } as never,
    infra: { execSql: async () => [] } as never,
    isOnline: () => overrides?.online ?? true,
    log: () => undefined,
    reportSecurityIncident: () => undefined,
    resolveTrustedUserIdentity: async () => null,
    withPrincipalHistoryProtection: async () => {
      throw new Error("simulated network failure");
    },
  } as never);
  const resolveTrustedUserIdentity = Object.assign(async () => null, {
    ...(overrides?.withDeviceChain === false
      ? {}
      : {
          userDeviceChain: {
            resolveCurrentEncryptionKey: async () => null,
          },
        }),
  });
  const base = {
    apiClient: {
      recoverPendingPrincipalMutation: async () => undefined,
    },
    auth: {
      authToken: "token-1",
      defaultOrganizationId:
        overrides && "defaultOrganizationId" in overrides
          ? overrides.defaultOrganizationId
          : "org-personal",
      isAuthenticated: overrides?.isAuthenticated ?? true,
      organizationId:
        overrides && "organizationId" in overrides
          ? overrides.organizationId
          : "org-shared",
      userId: "admin-1",
    },
    crypto: {
      artifactSigner: null,
      encapsulationKeyPair: null,
      signingFingerprint: "fp-admin-1",
      signingKeyPair,
      userEncryptionSecretKeys: [],
    },
    infra: {
      dbStatus: overrides?.dbStatus ?? "ready",
      execSql: async () => [],
      identityTrustDomain: "https://api.example.test",
    },
    principalPolicies,
    resolveTrustedUserIdentity,
    state: {
      domainScope,
      online: overrides?.online ?? true,
    },
    util: {
      logError: (message: string | Error, cause?: unknown) => {
        logged.push({ cause, message });
      },
      reportSecurityIncident: async () => undefined,
    },
  };
  return {
    logged,
    runtime: {
      identityTrustDomain: "https://api.example.test",
      sessionGeneration: 1,
      workflowInput: () => base,
    } as unknown as InternalRuntime,
  };
}

test("skips personal organization, non-admins, and missing prerequisites", async () => {
  const { logged, runtime } = createStubRuntime();
  expect(
    (
      await rotateStaleSharedOrganizationGroups({
        organizationId: "org-personal",
        runtime,
        stillCurrent: () => true,
      })
    ).status,
  ).toBe("skipped");

  expect(
    (
      await rotateStaleSharedOrganizationGroups({
        hooks: {
          readGroups: async () => null,
          resolveMemberEpochs: async () => new Map(),
          rotateGroup: async () => ({}),
        },
        organizationId: "org-shared",
        runtime,
        stillCurrent: () => true,
      })
    ).status,
  ).toBe("skipped");

  for (const overrides of [
    { online: false },
    { isAuthenticated: false },
    { dbStatus: "initializing" as const },
    { defaultOrganizationId: null },
    { withDeviceChain: false },
  ]) {
    const stub = createStubRuntime(overrides);
    expect(
      (
        await rotateStaleSharedOrganizationGroups({
          organizationId: "org-shared",
          runtime: stub.runtime,
          stillCurrent: () => true,
        })
      ).status,
    ).toBe("skipped");
    expect(stub.logged).toEqual([]);
  }
  expect(logged).toEqual([]);
});

test("rotates stale groups in Admins -> Members -> custom order and skips fresh groups", async () => {
  const { runtime } = createStubRuntime();
  const rotated: string[] = [];
  const outcome = await rotateStaleSharedOrganizationGroups({
    hooks: {
      readGroups: async () => ({
        adminGroupId: "admins",
        groups: [
          {
            envelopes: [{ userId: "bob", userKeyEpoch: 1 }],
            groupId: "custom-z",
          },
          {
            envelopes: [{ userId: "alice", userKeyEpoch: 2 }],
            groupId: "custom-fresh",
          },
          {
            envelopes: [{ userId: "bob", userKeyEpoch: 1 }],
            groupId: "members",
          },
          {
            envelopes: [{ userId: "bob", userKeyEpoch: 1 }],
            groupId: "admins",
          },
          {
            envelopes: [{ userId: "bob", userKeyEpoch: 1 }],
            groupId: "custom-a",
          },
        ],
        memberGroupId: "members",
      }),
      resolveMemberEpochs: async () =>
        new Map([
          ["alice", 2],
          ["bob", 2],
        ]),
      rotateGroup: async (groupId) => {
        rotated.push(groupId);
        return {};
      },
    },
    organizationId: "org-shared",
    runtime,
    stillCurrent: () => true,
  });
  expect(outcome).toEqual({
    lastReadModelCursor: undefined,
    rotatedGroupIds: ["admins", "members", "custom-a", "custom-z"],
    status: "rotated",
  });
  expect(rotated).toEqual(["admins", "members", "custom-a", "custom-z"]);
});

test("retries retryable conflict, skips if a co-admin already rotated, and reports failed when all attempts fail", async () => {
  const { logged, runtime } = createStubRuntime();
  let editorsAttempts = 0;
  let coAdminRotated = false;
  const outcome = await rotateStaleSharedOrganizationGroups({
    hooks: {
      readGroups: async (groupIds) => {
        if (groupIds?.[0] === "co-admin-group" && coAdminRotated) {
          return {
            adminGroupId: "admins",
            groups: [
              {
                envelopes: [{ userId: "bob", userKeyEpoch: 2 }],
                groupId: "co-admin-group",
              },
            ],
            memberGroupId: "members",
          };
        }
        return {
          adminGroupId: "admins",
          groups: [
            {
              envelopes: [{ userId: "bob", userKeyEpoch: 1 }],
              groupId: "editors",
            },
            {
              envelopes: [{ userId: "bob", userKeyEpoch: 1 }],
              groupId: "co-admin-group",
            },
          ],
          memberGroupId: "members",
        };
      },
      resolveMemberEpochs: async () => new Map([["bob", 2]]),
      rotateGroup: async (groupId) => {
        if (groupId === "editors") {
          editorsAttempts += 1;
          if (editorsAttempts === 1) {
            throw new ProjectionDependencyUnavailableError("head moved");
          }
          return {};
        }
        // First attempt conflicts because a co-admin just rotated it.
        coAdminRotated = true;
        throw new ProjectionDependencyUnavailableError("co-admin won");
      },
    },
    organizationId: "org-shared",
    runtime,
    stillCurrent: () => true,
  });
  expect(outcome).toMatchObject({
    rotatedGroupIds: ["editors"],
    status: "rotated",
  });
  expect(editorsAttempts).toBe(2);

  // Distinct `failed` status when stale groups exist but every rotation fails.
  const failed = await rotateStaleSharedOrganizationGroups({
    hooks: {
      readGroups: async () => ({
        adminGroupId: "admins",
        groups: [
          {
            envelopes: [{ userId: "bob", userKeyEpoch: 1 }],
            groupId: "editors",
          },
        ],
        memberGroupId: "members",
      }),
      resolveMemberEpochs: async () => new Map([["bob", 2]]),
      rotateGroup: async () => {
        throw new Error("server refused");
      },
    },
    organizationId: "org-shared",
    runtime,
    stillCurrent: () => true,
  });
  expect(failed).toEqual({ failedGroupIds: ["editors"], status: "failed" });
  expect(logged).toHaveLength(1);
});

test("scheduler serializes passes, runs coalesced rescan without overlap, and honors cursor cooldown", async () => {
  const { runtime } = createStubRuntime();
  let activeScans = 0;
  let maxConcurrentScans = 0;
  let totalScans = 0;
  let nowMs = 1_000;
  const firstScanGate = Promise.withResolvers<void>();

  const hooks = {
    now: () => nowMs,
    readGroups: async () => {
      totalScans += 1;
      activeScans += 1;
      maxConcurrentScans = Math.max(maxConcurrentScans, activeScans);
      if (totalScans === 1) {
        await firstScanGate.promise;
      }
      activeScans -= 1;
      return {
        adminGroupId: "admins",
        groups: [
          {
            envelopes: [{ userId: "bob", userKeyEpoch: 1 }],
            groupId: "admins",
          },
        ],
        memberGroupId: "members",
      };
    },
    resolveMemberEpochs: async () => new Map([["bob", 1]]),
    rotateGroup: async () => ({}),
  };

  const first = scheduleSharedOrganizationEpochRotation({
    hooks,
    organizationId: "org-shared",
    readModelCursor: "cursor-1",
    runtime,
  });
  const second = scheduleSharedOrganizationEpochRotation({
    hooks,
    organizationId: "org-shared",
    readModelCursor: "cursor-1",
    runtime,
  });
  expect(second).toBe(first);
  firstScanGate.resolve();
  await first;

  // First pass plus one coalesced rescan ran strictly serially (never overlapped).
  expect(totalScans).toBe(2);
  expect(maxConcurrentScans).toBe(1);

  // Same cursor within cooldown skips redundant scan.
  await scheduleSharedOrganizationEpochRotation({
    hooks,
    organizationId: "org-shared",
    readModelCursor: "cursor-1",
    runtime,
  });
  expect(totalScans).toBe(2);

  // Changed cursor or elapsed cooldown triggers a fresh scan.
  await scheduleSharedOrganizationEpochRotation({
    hooks,
    organizationId: "org-shared",
    readModelCursor: "cursor-2",
    runtime,
  });
  expect(totalScans).toBe(3);

  nowMs += 31_000;
  await scheduleSharedOrganizationEpochRotation({
    hooks,
    organizationId: "org-shared",
    readModelCursor: "cursor-2",
    runtime,
  });
  expect(totalScans).toBe(4);
});
