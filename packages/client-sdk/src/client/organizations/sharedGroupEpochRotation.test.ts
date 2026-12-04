import { expect, test } from "bun:test";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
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

test("skips personal organization so personal rotation remains owned by deviceRemovalRotation", async () => {
  const { logged, runtime } = createStubRuntime();
  const outcome = await rotateStaleSharedOrganizationGroups({
    organizationId: "org-personal",
    runtime,
    stillCurrent: () => true,
  });
  expect(outcome.status).toBe("skipped");
  expect(logged).toEqual([]);
});

test("skips when offline, unauthenticated, database unready, or session superseded", async () => {
  for (const overrides of [
    { online: false },
    { isAuthenticated: false },
    { dbStatus: "initializing" as const },
    { defaultOrganizationId: null },
    { withDeviceChain: false },
  ]) {
    const { logged, runtime } = createStubRuntime(overrides);
    const outcome = await rotateStaleSharedOrganizationGroups({
      organizationId: "org-shared",
      runtime,
      stillCurrent: () => true,
    });
    expect(outcome.status).toBe("skipped");
    expect(logged).toEqual([]);
  }
  const { runtime } = createStubRuntime();
  const superseded = await rotateStaleSharedOrganizationGroups({
    organizationId: "org-shared",
    runtime,
    stillCurrent: () => false,
  });
  expect(superseded.status).toBe("skipped");
});

test("scheduleSharedOrganizationEpochRotation never rejects when background scan fails and coalesces concurrent triggers", async () => {
  const { logged, runtime } = createStubRuntime();
  const first = scheduleSharedOrganizationEpochRotation({
    organizationId: "org-shared",
    runtime,
  });
  const second = scheduleSharedOrganizationEpochRotation({
    organizationId: "org-shared",
    runtime,
  });
  // Both calls share the active serialized slot promise without overlapping.
  expect(second).toBe(first);
  await expect(first).resolves.toBeUndefined();
  expect(logged.length).toBeGreaterThanOrEqual(1);
});

test("scheduleSharedOrganizationEpochRotation is a no-op for personal organizations or offline runtimes", async () => {
  const { logged, runtime } = createStubRuntime();
  await expect(
    scheduleSharedOrganizationEpochRotation({
      organizationId: "org-personal",
      runtime,
    }),
  ).resolves.toBeUndefined();
  expect(logged).toEqual([]);

  const offline = createStubRuntime({ online: false });
  await expect(
    scheduleSharedOrganizationEpochRotation({
      organizationId: "org-shared",
      runtime: offline.runtime,
    }),
  ).resolves.toBeUndefined();
  expect(offline.logged).toEqual([]);
});
