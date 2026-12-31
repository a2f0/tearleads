import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { BACKUP_HEADER_SIZE } from "@tearleads/client-sdk";
import { fireEvent, render, waitFor } from "@testing-library/react";
import {
  cleanupIdentityManagerTestEnvironment,
  createIdentityManagerHostConfig,
  TestWebSocket,
} from "../../../test/helpers/identity/identityManagerTestRuntime";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import { AppRuntimeProvider } from "../../providers/AppRuntimeProvider";
import { BackupRestoreApp } from "./BackupRestoreApp";

const originalWebSocket = globalThis.WebSocket;

beforeAll(() => {
  Reflect.set(globalThis, "WebSocket", TestWebSocket);
});
afterAll(() => {
  Reflect.set(globalThis, "WebSocket", originalWebSocket);
});
afterEach(cleanupIdentityManagerTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

test("BackupRestoreApp streams backup export via saveFileStream and handles save-picker cancellation without reporting success", async () => {
  const receivedChunks: Uint8Array[] = [];
  let legacySaveCalled = false;
  let cancelNextSave = false;
  const hostConfig = createIdentityManagerHostConfig().withOverrides({
    createFileSaver: () => ({
      async saveFile() {
        legacySaveCalled = true;
      },
      async saveFileStream(request) {
        if (cancelNextSave) {
          return "cancelled";
        }
        for await (const chunk of request.chunks) {
          receivedChunks.push(chunk.slice());
        }
        return "saved";
      },
    }),
  });
  const view = render(
    <AppRuntimeProvider autoProvisionEnabled={false} hostConfig={hostConfig}>
      <BackupRestoreApp />
    </AppRuntimeProvider>,
  );
  fireEvent.click(
    await view.findByRole("button", { name: "Generate Key Pair" }),
  );
  await view.findByRole("button", { name: "Export Backup" });

  // Export unencrypted via saveFileStream: chunks arrive and status confirms completion.
  fireEvent.click(view.getByRole("checkbox"));
  fireEvent.click(view.getByRole("button", { name: "Export Backup" }));
  await waitFor(() => {
    expect(view.queryByText(/Backup exported:/u)).toBeTruthy();
  });
  expect(legacySaveCalled).toBe(false);
  expect(receivedChunks.length).toBeGreaterThanOrEqual(1);
  const totalBytes = receivedChunks.reduce(
    (sum, chunk) => sum + chunk.byteLength,
    0,
  );
  expect(totalBytes).toBeGreaterThan(BACKUP_HEADER_SIZE);

  // Dismissing the save picker resolves without reading chunks and must not display "Backup exported:".
  cancelNextSave = true;
  fireEvent.click(view.getByRole("button", { name: "Export Backup" }));
  await waitFor(() => {
    const btn = view.getByRole("button", { name: "Export Backup" });
    expect(btn instanceof HTMLButtonElement && !btn.disabled).toBe(true);
  });
  expect(view.queryByText(/Backup exported:/u)).toBeNull();
});

test("BackupRestoreApp surfaces storage-full guidance when saveFileStream rejects with QuotaExceededError", async () => {
  const hostConfig = createIdentityManagerHostConfig().withOverrides({
    createFileSaver: () => ({
      async saveFile() {
        throw new Error("should not call saveFile");
      },
      async saveFileStream(request) {
        for await (const _chunk of request.chunks) {
          const err = new Error("The quota has been exceeded.");
          err.name = "QuotaExceededError";
          throw err;
        }
        return "saved";
      },
    }),
  });
  const view = render(
    <AppRuntimeProvider autoProvisionEnabled={false} hostConfig={hostConfig}>
      <BackupRestoreApp />
    </AppRuntimeProvider>,
  );
  fireEvent.click(
    await view.findByRole("button", { name: "Generate Key Pair" }),
  );
  await view.findByRole("button", { name: "Export Backup" });

  fireEvent.click(view.getByRole("checkbox"));
  fireEvent.click(view.getByRole("button", { name: "Export Backup" }));
  await waitFor(() => {
    expect(view.queryByText(/storage is full/iu)).toBeTruthy();
  });
});
