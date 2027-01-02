import { expect, test } from "bun:test";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { createDeferred } from "../../../../test/helpers/deferred";
import { engineWith } from "../../../../test/helpers/engine/engineWith";
import { installIdentityDataTestStorage } from "../../../../test/helpers/identity/identityDataTestStorage";
import { createIdentityManagerHostConfig } from "../../../../test/helpers/identity/identityManagerTestRuntime";
import {
  isolateIdentityRuntime,
  renderInIdentityRuntime,
} from "../../../../test/helpers/identity/renderInIdentityRuntime";
import { PANE_ASYNC_TEST_TIMEOUT_MS } from "../../../../test/helpers/pane/paneTestUtils";
import { DESTROY_KEY_PACKAGE_CONFIRMATION_PHRASE } from "../../../components/shared/DestroyKeyPackageConfirmationDialog";
import { useDatabase } from "../../../providers/db/DatabaseProvider";
import { sqliteDbNameForSigningFingerprint } from "../../../providers/db/sqliteDbName";
import { IdentityManager } from "../IdentityManager";

const restores = isolateIdentityRuntime();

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
  const host = createIdentityManagerHostConfig();
  const { createEngineClient, deleteEngineDatabase } = host;
  if (!createEngineClient || !deleteEngineDatabase) {
    throw new Error("Missing test engine factory");
  }
  const gate = createDeferred();
  let deleteCalls = 0;
  let opfs: ReturnType<typeof installIdentityDataTestStorage> | null = null;
  let fingerprint = "";
  let dbStatus = "idle";
  const hostConfig = host.withOverrides({
    createEngineClient: async (options) => {
      const client = await createEngineClient(options);
      return engineWith(client, {
        deleteDatabase: async () => {
          deleteCalls += 1;
          await gate.promise;
          if (failure === "sqlite") {
            throw new Error("Planned worker delete failure");
          }
          await client.deleteDatabase?.();
          opfs?.databases.delete(
            sqliteDbNameForSigningFingerprint(fingerprint).slice(1),
          );
        },
      });
    },
    deleteEngineDatabase: async (options) => {
      await deleteEngineDatabase(options);
      opfs?.databases.delete(options.dbName.slice(1));
    },
  });
  const { tearleads: sdk, view } = await renderInIdentityRuntime(
    <>
      <DatabaseStatusProbe
        onStatus={(status) => {
          dbStatus = status;
        }}
      />
      <IdentityManager />
    </>,
    { hostConfig },
  );
  await act(async () => {
    await sdk.identity.setKeyPairs({
      encapsulationKeyPair: null,
      signingKeyPair: generateSigningSeedAndKeyPair(),
    });
  });
  await waitFor(() => {
    expect(dbStatus).toBe("ready");
  });
  fingerprint = sdk.identity.signingFingerprint ?? "";
  opfs = installIdentityDataTestStorage([fingerprint, "b".repeat(64)]);
  restores.push(opfs.restore);
  if (failure === "blobs") {
    opfs.failNextRemoval("blobs");
  }
  return {
    view,
    sdk,
    opfs,
    fingerprint,
    gate,
    getDbStatus: () => dbStatus,
    getDeleteCalls: () => deleteCalls,
  };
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
      } finally {
        // Before anything is taken down, or the deletion would run without the
        // fake storage.
        await act(async () => {
          gate.resolve();
        });
      }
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
      expect(opfs.blobs).toEqual(new Set(["b".repeat(64)]));
      expect(sdk.identity.signingFingerprint).toBeNull();
      expect(fixture.getDbStatus()).toBe("idle");
      expect(view.getByText("No key pair")).toBeTruthy();
    },
    PANE_ASYNC_TEST_TIMEOUT_MS,
  );
}
