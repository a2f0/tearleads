import { afterEach, expect, test } from "bun:test";
import { blobThumbnailNamespace, type Tearleads } from "@tearleads/client-sdk";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { createDeferred } from "../../../../test/helpers/deferred";
import { installIdentityDataTestStorage } from "../../../../test/helpers/identityDataTestStorage";
import {
  cleanupIdentityManagerTestEnvironment,
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
  TestWebSocket,
} from "../../../../test/helpers/identityManagerTestRuntime";
import "../../../../test/helpers/msw/server";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import { PANE_ASYNC_TEST_TIMEOUT_MS } from "../../../../test/helpers/paneTestUtils";
import { DESTROY_KEY_PACKAGE_CONFIRMATION_PHRASE } from "../../../components/shared/DestroyKeyPackageConfirmationDialog";
import { useDatabase } from "../../../providers/db/DatabaseProvider";
import { sqliteDbNameForSigningFingerprint } from "../../../providers/db/sqliteDbName";
import { IdentityManager } from "../IdentityManager";

afterEach(cleanupIdentityManagerTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

function DatabaseStatusProbe({
  onStatus,
}: {
  readonly onStatus: (status: string) => void;
}) {
  const { status } = useDatabase();
  onStatus(status);
  return null;
}

async function renderDestruction(failure: "sqlite" | "blobs") {
  const originalWebSocket = globalThis.WebSocket;
  const host = createIdentityManagerHostConfig();
  const baseCreateEngineClient = host.createEngineClient;
  const baseDeleteEngineDatabase = host.deleteEngineDatabase;
  if (!baseCreateEngineClient || !baseDeleteEngineDatabase) {
    throw new Error("Missing test engine factory");
  }
  const gate = createDeferred();
  let deleteCalls = 0;
  let opfs: ReturnType<typeof installIdentityDataTestStorage> | null = null;
  let fingerprint = "";
  const dbStatusRef: { current: string } = { current: "idle" };
  const hostConfig = host.withOverrides({
    createEngineClient: async (options) => {
      const client = await baseCreateEngineClient(options);
      const origDelete = client.deleteDatabase;
      return {
        ...client,
        close: () => client.close(),
        deleteDatabase: async () => {
          deleteCalls += 1;
          await gate.promise;
          if (failure === "sqlite") {
            throw new Error("Planned worker delete failure");
          }
          await origDelete?.();
          opfs?.databases.delete(
            sqliteDbNameForSigningFingerprint(fingerprint).slice(1),
          );
        },
        dispatch: (cmd) => client.dispatch(cmd),
        getRevisions: () => client.getRevisions(),
        getSnapshot: (slice, params) => client.getSnapshot(slice, params),
        ...(client.onHttpMetric
          ? {
              onHttpMetric: (listener) =>
                client.onHttpMetric?.(listener) ?? (() => {}),
            }
          : {}),
        onSyncError: (listener) => client.onSyncError(listener),
        onSyncStatus: (listener) => client.onSyncStatus(listener),
        ...(client.onSyncTrace
          ? {
              onSyncTrace: (listener) =>
                client.onSyncTrace?.(listener) ?? (() => {}),
            }
          : {}),
        refreshSlice: (slice, params) => client.refreshSlice(slice, params),
        subscribe: (slice, listener, params) =>
          client.subscribe(slice, listener, params),
        ...(client.terminateNow
          ? { terminateNow: () => client.terminateNow?.() }
          : {}),
      };
    },
    deleteEngineDatabase: async (options) => {
      await baseDeleteEngineDatabase(options);
      opfs?.databases.delete(options.dbName.slice(1));
    },
  });
  const sdkRef: { current: Tearleads | null } = { current: null };
  let view: ReturnType<typeof render> | null = null;
  const dispose = () => {
    gate.resolve();
    view?.unmount();
    opfs?.restore();
    Reflect.set(globalThis, "WebSocket", originalWebSocket);
  };
  try {
    Reflect.set(globalThis, "WebSocket", TestWebSocket);
    view = render(
      <IdentityManagerTestRuntime
        hostConfig={hostConfig}
        onTearleadsReady={(sdk) => {
          sdkRef.current = sdk;
        }}
      >
        <DatabaseStatusProbe
          onStatus={(status) => {
            dbStatusRef.current = status;
          }}
        />
        <IdentityManager />
      </IdentityManagerTestRuntime>,
    );
    await waitFor(() => {
      expect(sdkRef.current).not.toBeNull();
    });
    const sdk = sdkRef.current;
    if (!sdk) {
      throw new Error("Missing SDK");
    }
    await act(async () => {
      await sdk.identity.setKeyPairs({
        encapsulationKeyPair: null,
        signingKeyPair: generateSigningSeedAndKeyPair(),
      });
    });
    await waitFor(() => {
      expect(dbStatusRef.current).toBe("ready");
    });
    fingerprint = sdk.identity.signingFingerprint ?? "";
    opfs = installIdentityDataTestStorage([fingerprint, "b".repeat(64)]);
    if (failure === "blobs") {
      opfs.failNextRemoval("blobs");
    }
    return {
      view,
      sdk,
      opfs,
      fingerprint,
      gate,
      getDbStatus: () => dbStatusRef.current,
      getDeleteCalls: () => deleteCalls,
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

for (const failure of ["sqlite", "blobs"] as const) {
  test(
    `destroy dialog blocks during wipe and retries ${failure} failure for the original identity`,
    async () => {
      const fixture = await renderDestruction(failure);
      const { view, sdk, opfs, fingerprint, gate } = fixture;
      try {
        fireEvent.click(view.getByRole("button", { name: "General" }));
        fireEvent.click(
          await view.findByRole("button", { name: "Destroy Key Pair" }),
        );
        expect(
          view.getByText(
            /permanently deletes this identity's local private keys/u,
          ),
        ).toBeTruthy();
        fireEvent.change(
          view.getByLabelText(/Type Confirm delete to continue/u),
          { target: { value: DESTROY_KEY_PACKAGE_CONFIRMATION_PHRASE } },
        );
        fireEvent.click(
          view.getByRole("button", { name: "Destroy Key Package" }),
        );
        expect(
          (
            view.getByRole("button", {
              name: "Deleting local data...",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(true);
        expect(
          (view.getByRole("button", { name: "Cancel" }) as HTMLButtonElement)
            .disabled,
        ).toBe(true);
        expect(sdk.identity.signingFingerprint).toBeNull();
        expect(opfs.blobs.has(fingerprint)).toBe(true);
        expect(fixture.getDeleteCalls()).toBe(1);
        await act(async () => {
          gate.resolve();
        });
        await waitFor(() => {
          expect(view.getByRole("alert").textContent).toContain(
            "Retry to complete deletion",
          );
        });
        expect(view.getByRole("alert").textContent).toContain(
          "reloading can restore the saved identity",
        );
        expect(
          view
            .getByLabelText(/Type Confirm delete to continue/u)
            .getAttribute("aria-describedby"),
        ).toContain(view.getByRole("alert").id);
        expect(opfs.blobs.has(fingerprint)).toBe(true);
        fireEvent.click(
          view.getByRole("button", { name: "Destroy Key Package" }),
        );
        await waitFor(() => {
          expect(view.queryByRole("dialog")).toBeNull();
        });
        expect(opfs.databases).toEqual(
          new Set([`app-identity-${"b".repeat(64)}.db`]),
        );
        expect(opfs.blobs).toEqual(
          new Set(["b".repeat(64), blobThumbnailNamespace("b".repeat(64))]),
        );
        expect(sdk.identity.signingFingerprint).toBeNull();
        expect(fixture.getDbStatus()).toBe("idle");
        expect(view.getByText("No key pair")).toBeTruthy();
      } finally {
        fixture.dispose();
      }
    },
    PANE_ASYNC_TEST_TIMEOUT_MS,
  );
}
