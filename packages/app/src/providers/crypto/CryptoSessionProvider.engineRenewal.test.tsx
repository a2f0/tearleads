import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createEngineRuntimeShell,
  createMemoryBlobStore,
  type EngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
  type EngineWasmSyncStatus,
} from "@tearleads/client-sdk";
import { ensureRootLoginDeviceEnrolled } from "@tearleads/client-sdk/engine-workflows";
import {
  generateKemSeedAndKeyPair,
  generateSigningKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createFakeEngineClient } from "../../../test/helpers/fakeEngineClient";
import { CryptoSessionProvider } from "./CryptoSessionProvider";
import {
  mockProviderSurroundings,
  TEST_API_BASE_URL,
} from "./cryptoSessionProvider.testFixtures";

const restores: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const restore of restores.splice(0)) restore();
});

/** Mounts the provider over a ready engine whose status the test decides. */
function mountOverEngine() {
  const listeners = new Set<(status: EngineWasmSyncStatus) => void>();
  const dispatched: EngineClientCommand[] = [];
  const client: EngineClient = {
    ...createFakeEngineClient({
      async dispatch(command) {
        dispatched.push(command);
        if (command.method === "getDeviceEnrollment") {
          return {
            enrollment: { keyEpochCount: 2, status: "enrolled" },
            kind: "deviceEnrollment",
          } as EngineClientCommandResult;
        }
        throw new Error(`unexpected command: ${command.method}`);
      },
    }).client,
    onSyncStatus(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: TEST_API_BASE_URL,
  });
  restores.push(() => tearleads.dispose());
  const renewExpired = spyOn(
    tearleads.session,
    "renewExpired",
  ).mockResolvedValue(true);
  restores.push(
    () => renewExpired.mockRestore(),
    ...mockProviderSurroundings({
      client,
      database: "idle",
      identity: null,
      tearleads,
    }),
  );

  const view = render(<CryptoSessionProvider>{null}</CryptoSessionProvider>);
  return {
    dispatched,
    /** Signs in and lets the engine report `status`. */
    async report(status: Partial<EngineWasmSyncStatus>) {
      await act(async () => {
        // Without a local identity, mounting the provider clears the session.
        tearleads.session.setContext({
          authToken: "token",
          defaultOrganizationId: "org-own",
          isAuthenticated: true,
          userId: "user-1",
        });
        for (const listener of [...listeners])
          listener(status as EngineWasmSyncStatus);
      });
    },
    listeners,
    renewExpired,
    view,
  };
}

test("the app follows the engine's session renewals while its engine is ready", async () => {
  const app = mountOverEngine();
  await app.report({ sessionStanding: "sign_in_required" });
  expect(app.renewExpired).toHaveBeenCalledTimes(1);

  app.view.unmount();
  expect(app.listeners.size).toBe(0);
});

test("the app finishes a removed device's key rotation once it connects", async () => {
  const app = mountOverEngine();
  await app.report({
    authenticated: true,
    lifecycle: "active",
    pendingAttachmentSyncs: [],
    pendingDocumentSyncs: [],
    pendingHttpRequestId: null,
    realtimeState: "acknowledged",
  });
  // The install looks up whether its user was given a new key; the rest of the
  // check is covered beside the SDK's binding.
  await waitFor(() =>
    expect(app.dispatched).toContainEqual({
      identityTrustDomain: TEST_API_BASE_URL,
      method: "getDeviceEnrollment",
      userId: "user-1",
    }),
  );
});

test("the app retries a transiently failed root-key enrollment when connectivity returns", async () => {
  let enrollCalls = 0;
  let enrollmentStatus: "enrolled" | null = null;
  const client = createFakeEngineClient({
    async dispatch(command) {
      if (command.method === "getDeviceEnrollment") {
        return {
          enrollment: enrollmentStatus
            ? {
                chainStateHash: "head-1",
                chainVersion: 1,
                deviceId: "dev-1",
                status: enrollmentStatus,
              }
            : null,
          kind: "deviceEnrollment",
        } as EngineClientCommandResult;
      }
      if (command.method === "getOrganizationRoot") {
        return {
          kind: "organizationRoot",
          rootContainerId: null,
        } as unknown as EngineClientCommandResult;
      }
      if (command.method === "syncStatus" || command.method === "syncStart") {
        return {
          kind: "syncStatus",
          status: { authenticated: true, effects: [], lifecycle: "active" },
        } as unknown as EngineClientCommandResult;
      }
      if (
        command.method === "remoteAuthWorkflow" &&
        command.input.operation === "enrollDevice"
      ) {
        enrollCalls += 1;
        const ok = enrollCalls > 1;
        if (ok) enrollmentStatus = "enrolled";
        return {
          kind: "syncStatus",
          status: {
            authenticated: true,
            effects: [],
            lastWorkflowResult: ok
              ? {
                  data: { deviceId: "dev-1", outcome: "enrolled" },
                  kind: "remoteAuthWorkflow",
                  ok: true,
                  operation: "enrollDevice",
                  requestId: enrollCalls,
                }
              : {
                  error: "service unavailable",
                  kind: "remoteAuthWorkflow",
                  ok: false,
                  operation: "enrollDevice",
                  requestId: enrollCalls,
                  status: 503,
                },
            lifecycle: "active",
          },
        } as unknown as EngineClientCommandResult;
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
  }).client;
  const signingKeyPair = generateSigningKeyPair(new Uint8Array(32).fill(7));
  const signingFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: TEST_API_BASE_URL,
    blobStoreFactory: () => createMemoryBlobStore(),
    identity: {
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      signingFingerprint,
      signingKeyPair,
    },
  });
  restores.push(() => tearleads.dispose());
  restores.push(
    ...mockProviderSurroundings({
      client,
      database: "idle",
      identity: { signingFingerprint, signingKeyPair },
      tearleads,
    }),
  );

  render(<CryptoSessionProvider>{null}</CryptoSessionProvider>);

  await expect(
    ensureRootLoginDeviceEnrolled({
      apiBaseUrl: TEST_API_BASE_URL,
      client,
      data: { token: "token", userId: "user-1" },
      isCurrent: () => true,
      signingFingerprint: tearleads.identity.signingFingerprint,
      tearleads,
    }),
  ).rejects.toThrow("service unavailable");
  expect(enrollCalls).toBe(1);

  await act(async () => {
    tearleads.session.setContext({
      authToken: "token",
      defaultOrganizationId: "org-own",
      isAuthenticated: true,
      userId: "user-1",
    });
    tearleads.network.setOnline(false);
    tearleads.network.setOnline(true);
  });

  await waitFor(() => expect(enrollCalls).toBe(2));
});
