import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createEngineRuntimeShell,
  createMemoryBlobStore,
  type EngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
  type EngineWasmSyncStatus,
} from "@tearleads/client-sdk";
import { ORGANIZATION_ENGINE_SLICE_ID } from "@tearleads/core/engine-wasm";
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
  const sliceListeners = new Map<string, Set<() => void>>();
  const dispatched: EngineClientCommand[] = [];
  const client: EngineClient = {
    ...createFakeEngineClient({
      async dispatch(command) {
        dispatched.push(command);
        if (command.method === "remoteOrgWorkflow") {
          return {
            kind: "syncStatus",
            status: {
              effects: [],
              lastWorkflowResult: {
                data: { rotatedGroupIds: [], status: "none" },
                ok: true,
                operation: "flushPersonalOrgRotation",
              },
            },
          } as unknown as EngineClientCommandResult;
        }
        throw new Error(`unexpected command: ${command.method}`);
      },
    }).client,
    onSyncStatus(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribe(sliceId, listener) {
      const bucket = sliceListeners.get(sliceId) ?? new Set<() => void>();
      bucket.add(listener);
      sliceListeners.set(sliceId, bucket);
      return () => {
        bucket.delete(listener);
      };
    },
  };
  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: TEST_API_BASE_URL,
    blobStoreFactory: () => createMemoryBlobStore(),
    identity: {
      rootIdentity: {
        encapsulationPublicKey: new Uint8Array([1, 2, 3, 4]),
        signingFingerprint: "fp-user-1",
        signingPublicKey: new Uint8Array([5, 6, 7, 8]),
      },
    },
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
    emitSlice(sliceId: string) {
      for (const listener of [...(sliceListeners.get(sliceId) ?? [])])
        listener();
    },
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

test("the app looks at shared-organization keys when an organization changes", async () => {
  const app = mountOverEngine();
  await app.report({
    authenticated: true,
    lifecycle: "active",
    organizationMemberships: [
      {
        isPersonalOrganizationOwner: false,
        leaveRequestedAt: null,
        organizationId: "org-shared",
        syncPaused: false,
      },
    ],
    pendingAttachmentSyncs: [],
    pendingDocumentSyncs: [],
    pendingHttpRequestId: null,
    realtimeState: "acknowledged",
  });
  app.emitSlice(ORGANIZATION_ENGINE_SLICE_ID);
  await waitFor(() =>
    expect(app.dispatched).toContainEqual(
      expect.objectContaining({
        input: expect.objectContaining({
          includeAllMembers: true,
          operation: "flushPersonalOrgRotation",
          organizationId: "org-shared",
          userId: "user-1",
        }),
        method: "remoteOrgWorkflow",
      }),
    ),
  );
});
