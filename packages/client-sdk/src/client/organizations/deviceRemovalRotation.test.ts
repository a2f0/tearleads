import { expect, test } from "bun:test";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  clearPendingPersonalOrgRotation,
  loadPendingPersonalOrgRotation,
  markPendingPersonalOrgRotation,
} from "../../data/trustedUserIdentity";
import { PrincipalPolicyService } from "../../workflows/principals/principalPolicyService";
import type { InternalRuntime } from "../runtime/workflowRuntime";
import {
  flushPendingPersonalOrgRotation,
  recordAndRotatePersonalOrganizationAfterDeviceRemoval,
  rotatePersonalOrganizationAfterDeviceRemoval,
} from "./deviceRemovalRotation";

function stubRuntime(overrides?: {
  readonly defaultOrganizationId?: string | null;
  readonly dbStatus?: "ready" | "initializing";
}): InternalRuntime {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const principalPolicies = new PrincipalPolicyService({
    apiClient: {
      getPrincipalPolicyPages: async () => {
        throw new Error("simulated network outage");
      },
    } as never,
    infra: { execSql: async () => [] } as never,
    isOnline: () => true,
    log: () => undefined,
    reportSecurityIncident: () => undefined,
    resolveTrustedUserIdentity: async () => null,
    withPrincipalHistoryProtection: async () => {
      throw new Error("simulated network outage");
    },
  } as never);
  const base = {
    auth: {
      authToken: "token-1",
      defaultOrganizationId:
        overrides && "defaultOrganizationId" in overrides
          ? overrides.defaultOrganizationId
          : "org-personal",
      organizationId: "org-shared",
      userId: "user-1",
    },
    crypto: {
      artifactSigner: {
        kind: "root" as const,
        signingFingerprint: "fp-1",
        signingKeyPair,
      },
      encapsulationKeyPair: null,
      signingFingerprint: "fp-1",
      signingKeyPair,
      userEncryptionSecretKeys: [],
    },
    infra: {
      dbStatus: overrides?.dbStatus ?? "ready",
      execSql: async () => [],
      identityTrustDomain: "https://api.example.test",
    },
    principalPolicies,
  };
  return {
    identityTrustDomain: "https://api.example.test",
    workflowInput: () => base,
  } as unknown as InternalRuntime;
}

test("rotatePersonalOrganizationAfterDeviceRemoval returns rotated: false when prerequisites are missing", async () => {
  const logged: Array<{ message: string | Error; cause: unknown }> = [];
  const outcome = await rotatePersonalOrganizationAfterDeviceRemoval({
    logError: (message, cause) => logged.push({ message, cause }),
    runtime: stubRuntime({ defaultOrganizationId: null }),
    stillCurrent: () => true,
  });
  expect(outcome).toEqual({
    rotated: false,
    reason: "Personal organization rotation prerequisites are unavailable",
  });
  expect(logged).toEqual([]);
});

test("rotatePersonalOrganizationAfterDeviceRemoval returns rotated: false when sign-in is no longer current", async () => {
  const logged: Array<{ message: string | Error; cause: unknown }> = [];
  const outcome = await rotatePersonalOrganizationAfterDeviceRemoval({
    logError: (message, cause) => logged.push({ message, cause }),
    runtime: stubRuntime(),
    stillCurrent: () => false,
  });
  expect(outcome).toEqual({
    rotated: false,
    reason: "Personal organization rotation prerequisites are unavailable",
  });
  expect(logged).toEqual([]);
});

test("rotatePersonalOrganizationAfterDeviceRemoval logs and returns rotated: false when rotation throws", async () => {
  const logged: Array<{ message: string | Error; cause: unknown }> = [];
  const outcome = await rotatePersonalOrganizationAfterDeviceRemoval({
    logError: (message, cause) => logged.push({ message, cause }),
    runtime: stubRuntime(),
    stillCurrent: () => true,
  });
  expect(outcome.rotated).toBe(false);
  if (!outcome.rotated) {
    expect(outcome.reason).toContain("simulated network outage");
  }
  expect(logged).toHaveLength(1);
  expect(logged[0]?.message).toBe(
    "Personal organization rotation after device removal failed",
  );
});

test("recordAndRotatePersonalOrganizationAfterDeviceRemoval persists a pending marker on failure and flush retries it", async () => {
  const { close, execSql } = await createTestExecSql("pending-org-rotation");
  try {
    const scope = {
      identityTrustDomain: "https://api.example.test",
      userId: "user-1",
    };
    const logged: Array<{ message: string | Error; cause: unknown }> = [];
    const database = { execSql, status: "ready" as const };

    // Immediate rotation fails while offline -> durable marker stays at epoch 2.
    const outcome = await recordAndRotatePersonalOrganizationAfterDeviceRemoval(
      {
        database,
        identityTrustDomain: scope.identityTrustDomain,
        logError: (message, cause) => logged.push({ message, cause }),
        runtime: stubRuntime(),
        stillCurrent: () => true,
        targetKeyEpoch: 2,
        userId: scope.userId,
      },
    );
    expect(outcome.rotated).toBe(false);
    expect(await loadPendingPersonalOrgRotation(execSql, scope)).toBe(2);

    // Flushing before the install holds epoch 2 is a no-op and preserves the marker.
    const premature = await flushPendingPersonalOrgRotation({
      currentKeyEpoch: 1,
      database,
      identityTrustDomain: scope.identityTrustDomain,
      logError: (message, cause) => logged.push({ message, cause }),
      runtime: stubRuntime(),
      stillCurrent: () => true,
      userId: scope.userId,
    });
    expect(premature).toEqual({ status: "none" });
    expect(await loadPendingPersonalOrgRotation(execSql, scope)).toBe(2);

    // Flushing once epoch 2 keys are held attempts rotation and leaves the marker
    // intact if the retry still fails.
    const failedRetry = await flushPendingPersonalOrgRotation({
      currentKeyEpoch: 2,
      database,
      identityTrustDomain: scope.identityTrustDomain,
      logError: (message, cause) => logged.push({ message, cause }),
      runtime: stubRuntime(),
      stillCurrent: () => true,
      userId: scope.userId,
    });
    expect(failedRetry.status).toBe("failed");
    expect(await loadPendingPersonalOrgRotation(execSql, scope)).toBe(2);

    // Recording a newer removal (epoch 3) raises the marker, and clearing epoch 2
    // does not erase epoch 3; clearing epoch 3 removes the marker.
    await markPendingPersonalOrgRotation(execSql, scope, 3);
    expect(await loadPendingPersonalOrgRotation(execSql, scope)).toBe(3);
    await clearPendingPersonalOrgRotation(execSql, scope, 2);
    expect(await loadPendingPersonalOrgRotation(execSql, scope)).toBe(3);
    await clearPendingPersonalOrgRotation(execSql, scope, 3);
    expect(await loadPendingPersonalOrgRotation(execSql, scope)).toBeNull();
  } finally {
    close();
  }
});

test("a higher-epoch removal does not join an in-flight lower-epoch rotation or lose its own rotation attempt", async () => {
  const { close, execSql } = await createTestExecSql("serialized-org-rotation");
  try {
    const scope = {
      identityTrustDomain: "https://api.example.test",
      userId: "user-serialized",
    };
    const database = { execSql, id: "db-serialized", status: "ready" as const };
    const gate = Promise.withResolvers<void>();
    const invocations: number[] = [];

    const makeGatedRuntime = (epoch: number) => {
      const signingKeyPair = generateSigningSeedAndKeyPair();
      const principalPolicies = new PrincipalPolicyService({
        apiClient: {
          getPrincipalPolicyPages: async () => {
            throw new Error(`epoch-${epoch}-failed`);
          },
        } as never,
        infra: { execSql: async () => [] } as never,
        isOnline: () => true,
        log: () => undefined,
        reportSecurityIncident: () => undefined,
        resolveTrustedUserIdentity: async () => null,
        withPrincipalHistoryProtection: async () => {
          invocations.push(epoch);
          if (epoch === 2) await gate.promise;
          throw new Error(`epoch-${epoch}-failed`);
        },
      } as never);
      return {
        identityTrustDomain: scope.identityTrustDomain,
        workflowInput: () => ({
          auth: {
            authToken: "token-1",
            defaultOrganizationId: "org-personal",
            organizationId: "org-personal",
            userId: scope.userId,
          },
          crypto: {
            artifactSigner: {
              kind: "root" as const,
              signingFingerprint: "fp-1",
              signingKeyPair,
            },
            encapsulationKeyPair: null,
            signingFingerprint: "fp-1",
            signingKeyPair,
            userEncryptionSecretKeys: [],
          },
          infra: {
            dbStatus: "ready" as const,
            execSql,
            identityTrustDomain: scope.identityTrustDomain,
          },
          principalPolicies,
        }),
      } as unknown as InternalRuntime;
    };

    const epoch2Run = recordAndRotatePersonalOrganizationAfterDeviceRemoval({
      database,
      identityTrustDomain: scope.identityTrustDomain,
      logError: () => undefined,
      runtime: makeGatedRuntime(2),
      stillCurrent: () => true,
      targetKeyEpoch: 2,
      userId: scope.userId,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Epoch 3 starts while epoch 2 is still in flight; it must wait for epoch 2
    // and execute its own rotation rather than sharing epoch 2's promise.
    const epoch3Run = recordAndRotatePersonalOrganizationAfterDeviceRemoval({
      database,
      identityTrustDomain: scope.identityTrustDomain,
      logError: () => undefined,
      runtime: makeGatedRuntime(3),
      stillCurrent: () => true,
      targetKeyEpoch: 3,
      userId: scope.userId,
    });
    gate.resolve();
    const [res2, res3] = await Promise.all([epoch2Run, epoch3Run]);
    expect(res2.rotated).toBe(false);
    expect(res3.rotated).toBe(false);
    expect(invocations).toEqual([2, 3]);
    expect(await loadPendingPersonalOrgRotation(execSql, scope)).toBe(3);
  } finally {
    close();
  }
});

test("flushPendingPersonalOrgRotation inspects stale envelopes on any install at keyEpoch > 1 even without a local marker", async () => {
  const { close, execSql } = await createTestExecSql("cross-device-rotation");
  try {
    const scope = {
      identityTrustDomain: "https://api.example.test",
      userId: "user-cross-device",
    };
    const database = { execSql, id: "db-cross", status: "ready" as const };
    const logged: Array<{ message: string | Error; cause: unknown }> = [];

    // Epoch 1 with no marker is a fast no-op (no remote inspection).
    const epoch1 = await flushPendingPersonalOrgRotation({
      currentKeyEpoch: 1,
      database,
      identityTrustDomain: scope.identityTrustDomain,
      logError: (message, cause) => logged.push({ message, cause }),
      runtime: stubRuntime(),
      stillCurrent: () => true,
      userId: scope.userId,
    });
    expect(epoch1).toEqual({ status: "none" });
    expect(logged).toEqual([]);

    // Epoch > 1 with no local marker inspects the personal org for stale
    // envelopes so another surviving install recovers if the removing install
    // went offline before rotating.
    const epoch2 = await flushPendingPersonalOrgRotation({
      currentKeyEpoch: 2,
      database,
      identityTrustDomain: scope.identityTrustDomain,
      logError: (message, cause) => logged.push({ message, cause }),
      runtime: stubRuntime(),
      stillCurrent: () => true,
      userId: scope.userId,
    });
    expect(epoch2.status).toBe("failed");
    expect(logged).toHaveLength(1);
  } finally {
    close();
  }
});
