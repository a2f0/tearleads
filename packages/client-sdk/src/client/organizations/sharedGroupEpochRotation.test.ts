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
  readonly withSigningContext?: boolean;
  readonly identityTrustDomain?: string | null;
  readonly organizationId?: string | null;
  readonly userId?: string | null;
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
      userId: overrides && "userId" in overrides ? overrides.userId : "admin-1",
    },
    crypto:
      overrides?.withSigningContext === false
        ? {
            artifactSigner: null,
            encapsulationKeyPair: null,
            signingFingerprint: null,
            signingKeyPair: null,
            userEncryptionSecretKeys: [],
          }
        : {
            artifactSigner: null,
            encapsulationKeyPair: null,
            signingFingerprint: "fp-admin-1",
            signingKeyPair,
            userEncryptionSecretKeys: [],
          },
    infra: {
      dbStatus: overrides?.dbStatus ?? "ready",
      execSql: async () => [],
      identityTrustDomain:
        overrides && "identityTrustDomain" in overrides
          ? overrides.identityTrustDomain
          : "https://api.example.test",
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
      identityTrustDomain:
        overrides && "identityTrustDomain" in overrides
          ? overrides.identityTrustDomain
          : "https://api.example.test",
      sessionGeneration: 1,
      workflowInput: () => base,
    } as unknown as InternalRuntime,
  };
}

test("each prerequisite guard independently skips with a distinct reason against a passing baseline", async () => {
  const passHooks = {
    readGroups: async () => ({
      adminGroupId: "admins",
      groups: [
        {
          envelopes: [{ userId: "admin-1", userKeyEpoch: 1 }],
          groupId: "admins",
        },
      ],
      memberGroupId: "members",
    }),
    rotateGroup: async () => ({}),
  };
  // Positive control: baseline passes all prerequisites (using real deviceChain
  // check and no resolveMemberEpochs hook) and reaches `up_to_date`.
  const baseline = createStubRuntime();
  expect(
    await rotateStaleSharedOrganizationGroups({
      hooks: passHooks,
      organizationId: "org-shared",
      runtime: baseline.runtime,
      stillCurrent: () => true,
    }),
  ).toEqual({ status: "up_to_date" });

  // Flipping each individual guard turns the passing baseline into `skipped`
  // with that exact guard's reason.
  const cases: ReadonlyArray<{
    readonly expectedReason: string;
    readonly organizationId?: string;
    readonly overrides?: Parameters<typeof createStubRuntime>[0];
    readonly stillCurrent?: boolean;
  }> = [
    { expectedReason: "missing_organization_id", organizationId: "" },
    {
      expectedReason: "unauthenticated",
      overrides: { isAuthenticated: false },
    },
    { expectedReason: "offline", overrides: { online: false } },
    { expectedReason: "missing_user_id", overrides: { userId: null } },
    {
      expectedReason: "missing_default_organization",
      overrides: { defaultOrganizationId: null },
    },
    { expectedReason: "personal_organization", organizationId: "org-personal" },
    {
      expectedReason: "missing_signing_context",
      overrides: { withSigningContext: false },
    },
    {
      expectedReason: "missing_trust_domain",
      overrides: { identityTrustDomain: null },
    },
    {
      expectedReason: "database_not_ready",
      overrides: { dbStatus: "initializing" },
    },
    {
      expectedReason: "missing_device_chain_resolver",
      overrides: { withDeviceChain: false },
    },
    { expectedReason: "not_current", stillCurrent: false },
  ];
  for (const entry of cases) {
    const stub = createStubRuntime(entry.overrides);
    const outcome = await rotateStaleSharedOrganizationGroups({
      hooks: passHooks,
      organizationId: entry.organizationId ?? "org-shared",
      runtime: stub.runtime,
      stillCurrent: () => entry.stillCurrent ?? true,
    });
    expect(outcome).toEqual({
      reason: entry.expectedReason,
      status: "skipped",
    });
    expect(stub.logged).toEqual([]);
  }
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

test("retries retryable conflict including transient recheck failure, skips co-admin win, and reports failed or aborted", async () => {
  const { logged, runtime } = createStubRuntime();
  let editorsAttempts = 0;
  let recheckCalls = 0;
  let coAdminRotated = false;
  const outcome = await rotateStaleSharedOrganizationGroups({
    hooks: {
      readGroups: async (groupIds) => {
        if (groupIds?.[0] === "editors") {
          recheckCalls += 1;
          if (recheckCalls === 1) {
            throw new ProjectionDependencyUnavailableError(
              "recheck head moved",
            );
          }
        }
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
  expect(recheckCalls).toBe(2);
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

  // Mid-pass sign-out reports `aborted`, not `failed`.
  let current = true;
  const aborted = await rotateStaleSharedOrganizationGroups({
    hooks: {
      readGroups: async () => {
        current = false;
        return {
          adminGroupId: "admins",
          groups: [
            {
              envelopes: [{ userId: "bob", userKeyEpoch: 1 }],
              groupId: "editors",
            },
          ],
          memberGroupId: "members",
        };
      },
      resolveMemberEpochs: async () => new Map([["bob", 2]]),
      rotateGroup: async () => ({}),
    },
    organizationId: "org-shared",
    runtime,
    stillCurrent: () => current,
  });
  expect(aborted).toEqual({ status: "aborted" });
});

test("scheduler serializes passes, propagates coalesced cursor, backs off after failure, and honors cooldown", async () => {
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
      if (totalScans === 1) await firstScanGate.promise;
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
  // Coalesce with a newer cursor while scan 1 is in flight.
  const second = scheduleSharedOrganizationEpochRotation({
    hooks,
    organizationId: "org-shared",
    readModelCursor: "cursor-2",
    runtime,
  });
  expect(second).toBe(first);
  firstScanGate.resolve();
  await first;

  expect(totalScans).toBe(2);
  expect(maxConcurrentScans).toBe(1);

  // Coalesced rescan stamped `cursor-2`, so repeating `cursor-2` within cooldown
  // skips a redundant third scan!
  await scheduleSharedOrganizationEpochRotation({
    hooks,
    organizationId: "org-shared",
    readModelCursor: "cursor-2",
    runtime,
  });
  expect(totalScans).toBe(2);

  // Advancing cursor or elapsing cooldown triggers a fresh scan.
  await scheduleSharedOrganizationEpochRotation({
    hooks,
    organizationId: "org-shared",
    readModelCursor: "cursor-3",
    runtime,
  });
  expect(totalScans).toBe(3);

  nowMs += 31_000;
  await scheduleSharedOrganizationEpochRotation({
    hooks,
    organizationId: "org-shared",
    readModelCursor: "cursor-3",
    runtime,
  });
  expect(totalScans).toBe(4);

  // Cursorless membership refresh runs after a feed scan, then throttles duplicates.
  await scheduleSharedOrganizationEpochRotation({
    hooks,
    organizationId: "org-shared",
    runtime,
  });
  await scheduleSharedOrganizationEpochRotation({
    hooks,
    organizationId: "org-shared",
    runtime,
  });
  expect(totalScans).toBe(5);

  // A failed rotation pass also backs off for cooldown instead of hammering.
  const failing = createStubRuntime();
  let failScans = 0;
  const failHooks = {
    now: () => nowMs,
    readGroups: async () => {
      failScans += 1;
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
    resolveMemberEpochs: async () => new Map([["bob", 2]]),
    rotateGroup: async () => {
      throw new Error("persistent error");
    },
  };
  await scheduleSharedOrganizationEpochRotation({
    hooks: failHooks,
    organizationId: "org-shared",
    readModelCursor: "cursor-fail",
    runtime: failing.runtime,
  });
  expect(failScans).toBe(1);
  await scheduleSharedOrganizationEpochRotation({
    hooks: failHooks,
    organizationId: "org-shared",
    readModelCursor: "cursor-fail",
    runtime: failing.runtime,
  });
  expect(failScans).toBe(1);
});
