import { expect, test } from "bun:test";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { PrincipalPolicyService } from "../../workflows/principals/principalPolicyService";
import type { InternalRuntime } from "../runtime/workflowRuntime";
import { rotatePersonalOrganizationAfterDeviceRemoval } from "./deviceRemovalRotation";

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
