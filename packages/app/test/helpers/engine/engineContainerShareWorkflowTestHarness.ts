import type { ContainerContentsStoreRuntime } from "@tearleads/client-sdk";
import { runEngineShareContainerWithUser } from "@tearleads/client-sdk/engine-workflows";
import type { EngineDeviceEnrollmentSummary } from "@tearleads/core/engine-wasm";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createWorkflowTransportHarness,
  makeBaseSyncStatus,
} from "../engineIntegrationHarness";

export async function createAuthorRuntime(
  userId: string,
  options?: { readonly enrolledDevice?: boolean | undefined },
) {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const encapsulationKeyPair = generateKemSeedAndKeyPair();
  const signingFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  const deviceSigning = options?.enrolledDevice
    ? generateSigningSeedAndKeyPair()
    : null;
  const deviceFingerprint = deviceSigning
    ? await toFingerprint(deviceSigning.signingPublicKey)
    : null;
  const enrollment: EngineDeviceEnrollmentSummary | null = deviceSigning
    ? {
        chainStateHash: "c".repeat(64),
        chainVersion: 2,
        deviceId: "laptop-1",
        encapsulationPublicKey: "",
        identityTrustDomain: "https://api.tearleads.test",
        keyEpochCount: 1,
        signingPublicKey: bytesToBase64(deviceSigning.signingPublicKey),
        status: "enrolled",
        updatedAt: "2026-01-01T00:00:00.000Z",
        userId,
      }
    : null;
  const runtime: Pick<ContainerContentsStoreRuntime, "auth" | "crypto"> = {
    auth: {
      isAuthenticated: true,
      organizationId: "org-1",
      rootContainerId: "root-1",
      userId,
    },
    crypto: {
      encapsulationKeyPair,
      signingFingerprint,
      signingKeyPair,
      userEncryptionSecretKeys: [],
    },
  };
  return {
    deviceFingerprint,
    encapsulationKeyPair,
    enrollment,
    runtime,
    signingFingerprint,
    signingKeyPair,
  };
}

export function createShareWorkflowHarness(input: {
  readonly enrollment?: EngineDeviceEnrollmentSummary | null;
  readonly onWorkflow: NonNullable<
    Parameters<typeof createWorkflowTransportHarness>[0]["onWorkflow"]
  >;
}) {
  return createWorkflowTransportHarness({
    onCommand(cmd) {
      if (cmd.method === "getDeviceEnrollment") {
        return {
          enrollment: input.enrollment ?? null,
          kind: "deviceEnrollment",
        };
      }
      if (cmd.method === "syncInstallCredentials") {
        return {
          kind: "syncStatus",
          status: makeBaseSyncStatus({ credentialsInstalled: true }),
        };
      }
      throw new Error(`Unexpected command: ${cmd.method}`);
    },
    onWorkflow: input.onWorkflow,
  });
}

export function shareWithBob(
  client: ReturnType<typeof createShareWorkflowHarness>["client"],
  runtime: Pick<ContainerContentsStoreRuntime, "auth" | "crypto">,
  accessLevel: "read" | "write" = "read",
) {
  return runEngineShareContainerWithUser({
    accessLevel,
    apiBaseUrl: "https://api.tearleads.test",
    client,
    containerId: "folder-1",
    organizationId: "org-1",
    runtime,
    userId: "user-bob",
  });
}
