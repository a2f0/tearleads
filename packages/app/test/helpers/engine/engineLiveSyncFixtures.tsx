import { createHash } from "node:crypto";
import type { EngineClient, EngineClientCommand } from "@tearleads/client-sdk";
import type { EngineLiveSyncTarget } from "@tearleads/client-sdk/engine-workflows";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import {
  type UseEngineLiveSyncInput,
  useEngineLiveSync,
} from "../../../src/providers/engine/sync/useEngineLiveSync";
import { createMockIdentityOpenedResult } from "../engineIntegrationHarness";
import { createFakeEngineClient } from "./fakeEngineClient";

export function LiveSyncHarness({
  input,
}: {
  readonly input: UseEngineLiveSyncInput;
}) {
  useEngineLiveSync(input);
  return null;
}

export function makeLiveSyncFixture(options?: {
  /** What the engine stored for this install's device, if it has one. */
  readonly deviceStatus?: "enrolled" | "pending" | "removed";
  /** What the first start of sync fails with. */
  readonly firstStartError?: Error;
  readonly startRetryBaseDelayMs?: number;
}) {
  const dispatched: EngineClientCommand[] = [];
  let emitSyncError: ((message: string) => void) | undefined;
  let emitSyncTrace: ((message: string) => void) | undefined;
  const loggedErrors: string[] = [];
  let startAttempts = 0;

  const { client: baseClient } = createFakeEngineClient({
    async dispatch(command) {
      if (command.method === "getDeviceEnrollment") {
        return {
          enrollment: options?.deviceStatus
            ? {
                chainStateHash: "hash-1",
                chainVersion: 2,
                contactsSystemSlotV2: "sys_v1_enrolled",
                deviceId: "paired-dev-1",
                encapsulationPublicKey: "enc-pub",
                identityTrustDomain: "https://api.tearleads.com",
                keyEpochCount: 1,
                signingPublicKey: "sig-pub",
                status: options.deviceStatus,
                updatedAt: "2026-01-01T00:00:00Z",
                userId: "user-1",
              }
            : null,
          kind: "deviceEnrollment",
        };
      }
      dispatched.push(command);
      if (command.method === "openIdentity") {
        return createMockIdentityOpenedResult(command.keyPairs);
      }
      if (command.method === "closeIdentity") {
        return { kind: "identityClosed" };
      }
      if (command.method === "syncStart") {
        startAttempts += 1;
        if (options?.firstStartError && startAttempts === 1) {
          throw options.firstStartError;
        }
      }
      return {
        kind: "syncStatus",
        status: {
          authenticated: true,
          credentialsInstalled: command.method === "syncInstallCredentials",
          effects: [],
          lastWorkflowResult: null,
          lifecycle: command.method === "syncLogout" ? "logged_out" : "active",
          pendingAttachmentSyncs: [],
          pendingDocumentSyncs: [],
          pendingHttpRequestId: null,
          primaryAttention: null,
          realtimeState: "disconnected",
          treeReady: false,
        },
      };
    },
  });
  const client: EngineClient = {
    ...baseClient,
    onSyncError(listener) {
      emitSyncError = listener;
      return () => {
        emitSyncError = undefined;
      };
    },
    onSyncTrace(listener) {
      emitSyncTrace = listener;
      return () => {
        emitSyncTrace = undefined;
      };
    },
  };

  const signingKeyPair = generateSigningSeedAndKeyPair();
  const kemKeyPair = generateKemSeedAndKeyPair();
  const signingFingerprint = createHash("sha256")
    .update(signingKeyPair.signingPublicKey)
    .digest("hex");
  const baseInput: UseEngineLiveSyncInput = {
    apiBaseUrl: "https://api.tearleads.com/v1",
    authToken: "token-a",
    crypto: {
      encapsulationKeyPair: kemKeyPair,
      signingFingerprint,
      signingKeyPair,
      userEncryptionSecretKeys: [kemKeyPair.secretKey],
    },
    enabled: true,
    engineClient: client,
    isAuthenticated: true,
    logError: (msg) =>
      loggedErrors.push(msg instanceof Error ? msg.message : msg),
    online: true,
    organizationId: "org-1",
    signingFingerprint,
    ...(options?.startRetryBaseDelayMs !== undefined
      ? { startRetryBaseDelayMs: options.startRetryBaseDelayMs }
      : {}),
    syncEnabled: true,
    userId: "user-1",
  };

  return {
    baseInput,
    dispatched,
    emitError: (msg: string) => emitSyncError?.(msg),
    emitTrace: (msg: string) => emitSyncTrace?.(msg),
    kemKeyPair,
    loggedErrors,
    signingFingerprint,
    signingKeyPair,
  };
}

export function makeTarget(
  overrides: Partial<EngineLiveSyncTarget> = {},
): EngineLiveSyncTarget {
  return {
    apiOrigin: "https://api.example.test",
    appKind: "documents",
    authToken: "tok-1",
    credentialsFingerprint: "cred-1",
    deviceId: "dev-1",
    online: true,
    organizationId: "org-1",
    suspended: false,
    userId: "user-1",
    ...overrides,
  };
}
