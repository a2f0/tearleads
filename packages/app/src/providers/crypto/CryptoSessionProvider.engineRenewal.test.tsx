import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createEngineRuntimeShell,
  type EngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
  type EngineWasmSyncStatus,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createFakeEngineClient } from "../../../test/helpers/fakeEngineClient";
import * as DatabaseProvider from "../db/DatabaseProvider";
import * as EngineProvider from "../engine/EngineProvider";
import * as AppHostConfigProvider from "../host/AppHostConfigProvider";
import * as IdentityProvider from "../identity/IdentityProvider";
import * as LocalKeyringLockProvider from "../local-keyring/LocalKeyringLockProvider";
import * as LogProvider from "../logging/LogProvider";
import * as TearleadsProvider from "../sdk/TearleadsProvider";
import { CryptoSessionProvider } from "./CryptoSessionProvider";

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
    apiBaseUrl: "https://api.example.test",
  });
  restores.push(() => tearleads.dispose());
  const renewExpired = spyOn(
    tearleads.session,
    "renewExpired",
  ).mockResolvedValue(true);
  const spies = [
    renewExpired,
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue(tearleads),
    spyOn(LogProvider, "useLog").mockReturnValue({
      log: () => undefined,
      logError: () => undefined,
    }),
    spyOn(AppHostConfigProvider, "useAppHostConfig").mockReturnValue({
      apiBaseUrl: "https://api.example.test",
    } as ReturnType<typeof AppHostConfigProvider.useAppHostConfig>),
    spyOn(DatabaseProvider, "useDatabase").mockReturnValue({
      client: null,
      ensureIdentityReady: () => Promise.resolve(),
      status: "idle",
    } as unknown as ReturnType<typeof DatabaseProvider.useDatabase>),
    spyOn(EngineProvider, "useOptionalEngineHost").mockReturnValue({
      getHostSnapshot: () => null,
      lifecycleSnapshot: { hasLifecycleOwner: false },
      state: { client, status: "ready" },
    } as unknown as EngineProvider.EngineHostContextValue),
    spyOn(IdentityProvider, "useIdentity").mockReturnValue({
      localIdentities: [],
      signingFingerprint: null,
      signingKeyPair: null,
    } as unknown as ReturnType<typeof IdentityProvider.useIdentity>),
    spyOn(LocalKeyringLockProvider, "useLocalKeyringLock").mockReturnValue({
      createLocalKeyring: undefined,
      isLocked: true,
    } as ReturnType<typeof LocalKeyringLockProvider.useLocalKeyringLock>),
  ];
  for (const spy of spies) restores.push(() => spy.mockRestore());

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
      identityTrustDomain: "https://api.example.test",
      method: "getDeviceEnrollment",
      userId: "user-1",
    }),
  );
});
