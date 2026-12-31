import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import {
  BACKUP_HEADER_SIZE,
  backupFileRequiresPassword,
  createBlobByteSource,
  type SaveFileRequest,
} from "@tearleads/client-sdk";
import {
  act,
  fireEvent,
  render,
  renderHook,
  waitFor,
} from "@testing-library/react";
import { createDeferred } from "../../../test/helpers/deferred";
import {
  cleanupIdentityManagerTestEnvironment,
  createIdentityManagerHostConfig,
  TestWebSocket,
} from "../../../test/helpers/identity/identityManagerTestRuntime";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import type { AppHostConfig } from "../../host/AppHostConfig";
import { AppRuntimeProvider } from "../../providers/AppRuntimeProvider";
import {
  type BackupProgress,
  useLocalBackupOperations,
} from "../../providers/db/useLocalBackupOperations";
import { useIdentity } from "../../providers/identity/IdentityProvider";
import { BackupRestoreApp } from "./BackupRestoreApp";

const originalWebSocket = globalThis.WebSocket;
// Real Rust WASM PBKDF2-HMAC-SHA-256 (600,000 iterations) backup key derivation
// can exceed Testing Library's default 1,000ms waitFor timeout on shared CI runners.
const BACKUP_CRYPTO_WAIT_OPTIONS = { timeout: 10_000 } as const;
const BACKUP_CRYPTO_TEST_TIMEOUT_MS = 30_000;

beforeAll(() => {
  Reflect.set(globalThis, "WebSocket", TestWebSocket);
});
afterAll(() => {
  Reflect.set(globalThis, "WebSocket", originalWebSocket);
});
afterEach(cleanupIdentityManagerTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

type LeftOut = Partial<Record<"droppedFileCount" | "droppedMoveCount", number>>;

/** The engine says that this much of the waiting work was left out. */
function leavingOut(hostConfig: AppHostConfig, leftOut: LeftOut) {
  const { createEngineClient } = hostConfig;
  if (!createEngineClient) throw new Error("This host has no engine.");
  return hostConfig.withOverrides({
    createEngineClient: async (...input) => {
      const client = await createEngineClient(...input);
      const dispatch: typeof client.dispatch = async (...command) => {
        const answer = await client.dispatch(...command);
        return answer.kind === "backupRestored"
          ? { ...answer, result: { ...answer.result, ...leftOut } }
          : answer;
      };
      return new Proxy(client, {
        get: (target, key) => {
          if (key === "dispatch") return dispatch;
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  });
}

async function renderBackupRestore(
  saveGate?: Promise<void>,
  base = createIdentityManagerHostConfig(),
) {
  const savedFiles: SaveFileRequest[] = [];
  const hostConfig = base.withOverrides({
    createFileSaver: () => ({
      async saveFile(request) {
        savedFiles.push(request);
        await saveGate;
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
  return { ...view, savedFiles };
}

type BackupRestoreView = Awaited<ReturnType<typeof renderBackupRestore>>;

function chooseBackup(
  view: BackupRestoreView,
  data: Uint8Array<ArrayBuffer> | Promise<Uint8Array<ArrayBuffer>>,
) {
  const file =
    data instanceof Uint8Array
      ? new File([data], "test.tbu", { type: "application/octet-stream" })
      : {
          name: "test.tbu",
          size: BACKUP_HEADER_SIZE,
          slice: (start = 0, end = BACKUP_HEADER_SIZE) => ({
            arrayBuffer: async () => (await data).slice(start, end).buffer,
          }),
        };
  fireEvent.change(view.getByLabelText("Backup Restore File"), {
    target: {
      files: [file],
    },
  });
}

async function exportBackup(view: BackupRestoreView, password?: string) {
  const previousCount = view.savedFiles.length;
  const checkbox = view.getByRole("checkbox");
  const isUnchecked = !(
    checkbox instanceof HTMLInputElement && checkbox.checked
  );
  if (password !== undefined) {
    if (!isUnchecked) fireEvent.click(checkbox);
    fireEvent.change(view.getByLabelText("Password"), {
      target: { value: password },
    });
    fireEvent.change(view.getByLabelText("Confirm Password"), {
      target: { value: password },
    });
  } else if (isUnchecked) {
    fireEvent.click(checkbox);
  }
  fireEvent.click(view.getByRole("button", { name: "Export Backup" }));
  await waitFor(
    () => expect(view.savedFiles.length).toBeGreaterThan(previousCount),
    password !== undefined ? BACKUP_CRYPTO_WAIT_OPTIONS : undefined,
  );
  const savedFile = view.savedFiles.at(-1);
  if (!savedFile) throw new Error("Backup was not saved.");
  expect(savedFile.fileName.endsWith(".tbu")).toBe(true);
  return savedFile.data;
}

test("exposes Backup and Restore as separate tabs, Backup first", async () => {
  const view = await renderBackupRestore();
  expect(view.container.querySelectorAll("main")).toHaveLength(0);
  expect(view.queryByRole("main")).toBeNull();
  expect(view.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Backup",
    "Restore",
  ]);
  expect(
    view.getByRole("tab", { name: "Backup" }).getAttribute("aria-selected"),
  ).toBe("true");
  expect(view.queryByRole("button", { name: "Export Backup" })).toBeTruthy();
  expect(view.queryByRole("button", { name: "Restore Backup" })).toBeNull();
  expect(view.queryByRole("button", { name: "Choose Backup File" })).toBeNull();
});

test("selecting the Restore tab swaps to the restore form", async () => {
  const view = await renderBackupRestore();
  fireEvent.click(view.getByRole("tab", { name: "Restore" }));
  expect(
    view.getByRole("tab", { name: "Restore" }).getAttribute("aria-selected"),
  ).toBe("true");
  expect(view.queryByRole("button", { name: "Restore Backup" })).toBeTruthy();
  expect(
    view.queryByRole("button", { name: "Choose Backup File" }),
  ).toBeTruthy();
  expect(view.queryByRole("button", { name: "Export Backup" })).toBeNull();
});

test("requires matching passwords unless the checkbox is checked", async () => {
  const view = await renderBackupRestore();
  fireEvent.click(view.getByRole("button", { name: "Export Backup" }));
  expect(view.queryByText("Enter a backup password.")).toBeTruthy();
  fireEvent.change(view.getByLabelText("Password"), {
    target: { value: "password" },
  });
  fireEvent.click(view.getByRole("button", { name: "Export Backup" }));
  expect(view.queryByText("Backup passwords do not match.")).toBeTruthy();
  expect(view.savedFiles).toHaveLength(0);
  fireEvent.click(view.getByRole("tab", { name: "Restore" }));
  expect(view.queryByText("Backup passwords do not match.")).toBeTruthy();
});

test("Choose Backup File does not submit the restore form", async () => {
  const view = await renderBackupRestore();
  fireEvent.click(view.getByRole("tab", { name: "Restore" }));
  const picker = spyOn(view.getByLabelText("Backup Restore File"), "click");
  try {
    fireEvent.click(view.getByRole("button", { name: "Choose Backup File" }));
    expect(picker).toHaveBeenCalledTimes(1);
    expect(view.queryByText("Choose a backup file.")).toBeNull();
  } finally {
    picker.mockRestore();
  }
});

test("the checkbox hides both password fields and restores them when unchecked", async () => {
  const view = await renderBackupRestore();
  const checkbox = view.getByRole("checkbox", {
    name: "Back up without a password",
  });
  expect(view.queryByLabelText("Password")).toBeTruthy();
  expect(view.queryByLabelText("Confirm Password")).toBeTruthy();
  fireEvent.click(checkbox);
  expect(view.queryByLabelText("Password")).toBeNull();
  expect(view.queryByLabelText("Confirm Password")).toBeNull();
  expect(view.queryByText(/Anyone with this unencrypted backup/)).toBeTruthy();
  fireEvent.click(checkbox);
  expect(view.queryByLabelText("Password")).toBeTruthy();
  expect(view.queryByLabelText("Confirm Password")).toBeTruthy();
  expect(view.queryByText(/Anyone with this unencrypted backup/)).toBeNull();
});

test.each([
  new Uint8Array([1, 2, 3]),
  new TextEncoder().encode('{"format":"unknown"}'),
])("a rejected file clears the picker for reselection", async (bytes) => {
  const view = await renderBackupRestore();
  fireEvent.click(view.getByRole("tab", { name: "Restore" }));
  const input = view.getByLabelText("Backup Restore File");
  if (!(input instanceof HTMLInputElement)) {
    throw new Error("Backup file input was not rendered.");
  }
  // Browsers populate a file input's value after the native picker returns.
  Object.defineProperty(input, "value", {
    configurable: true,
    writable: true,
    value: "C:\\fakepath\\test.tbu",
  });
  await act(async () => chooseBackup(view, bytes));
  expect(view.queryByText(/Backup file format is not supported/)).toBeTruthy();
  expect(view.queryByText("No backup file selected.")).toBeTruthy();
  expect(input.value).toBe("");
  fireEvent.click(view.getByRole("button", { name: "Restore Backup" }));
  expect(view.queryByText("Choose a backup file.")).toBeTruthy();
});

test("exports without a password despite stale mismatched fields and restores without prompting", async () => {
  const view = await renderBackupRestore();
  fireEvent.change(view.getByLabelText("Password"), {
    target: { value: "unused-password" },
  });
  const bytes = await exportBackup(view);
  expect(await backupFileRequiresPassword(bytes)).toBe(false);

  fireEvent.click(view.getByRole("tab", { name: "Restore" }));
  await act(async () => chooseBackup(view, bytes));
  expect(view.queryByLabelText("Password")).toBeNull();
  expect(view.queryByText(/This backup is not encrypted/)).toBeTruthy();
  fireEvent.click(
    view.getByRole("button", { name: "Restore Unencrypted Backup" }),
  );
  await waitFor(() =>
    expect(view.queryByText(/Backup restored:/)).toBeTruthy(),
  );
  expect(view.queryByRole("button", { name: "Reload App" })).toBeTruthy();
  // Nothing waited in this backup to be synced.
  expect(view.queryByText(/not (synced|uploaded) yet/)).toBeNull();
  // This backup has the root that the install made itself.
  expect(view.queryByText(/opens on a new, empty folder/)).toBeNull();
  expect(view.queryByLabelText("Password")).toBeTruthy();
  expect(view.queryByText(/This backup is not encrypted/)).toBeNull();
});

test.each([
  [
    { droppedMoveCount: 1 },
    ["This backup had 1 move or link that was not synced yet."],
  ],
  [
    { droppedFileCount: 1 },
    ["1 attached file was not uploaded yet, and this backup does not have it."],
  ],
  [
    { droppedFileCount: 2, droppedMoveCount: 3 },
    [
      "This backup had 3 moves or links that were not synced yet.",
      "2 attached files were not uploaded yet, and this backup does not have them.",
    ],
  ],
] satisfies [LeftOut, string[]][])(
  "says how much waiting work a restore left out: %j",
  async (leftOut, texts) => {
    const hostConfig = createIdentityManagerHostConfig();
    const view = await renderBackupRestore(
      undefined,
      leavingOut(hostConfig, leftOut),
    );
    const bytes = await exportBackup(view);
    fireEvent.click(view.getByRole("tab", { name: "Restore" }));
    await act(async () => chooseBackup(view, bytes));
    fireEvent.click(
      view.getByRole("button", { name: "Restore Unencrypted Backup" }),
    );
    await waitFor(() =>
      expect(view.queryByText(/Backup restored:/)).toBeTruthy(),
    );
    const shown = view.queryAllByText(/not (synced|uploaded) yet/);
    expect(shown).toHaveLength(texts.length);
    for (const text of texts) {
      expect(view.queryByText(text, { exact: false })).toBeTruthy();
    }
  },
);

test("Reload App clears the stale caches, keeps session records and reloads", async () => {
  const reload = spyOn(window.location, "reload").mockImplementation(
    () => undefined,
  );
  try {
    const view = await renderBackupRestore();
    const bytes = await exportBackup(view);
    fireEvent.click(view.getByRole("tab", { name: "Restore" }));
    await act(async () => chooseBackup(view, bytes));
    fireEvent.click(
      view.getByRole("button", { name: "Restore Unencrypted Backup" }),
    );
    await waitFor(() =>
      expect(view.queryByText(/Backup restored:/)).toBeTruthy(),
    );
    localStorage.setItem("tearleads.documents.peer-seed", "pre-restore");
    localStorage.setItem("tearleads.local-session:other:fingerprint", "kept");

    fireEvent.click(view.getByRole("button", { name: "Reload App" }));

    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(localStorage.getItem("tearleads.documents.peer-seed")).toBeNull();
    expect(
      localStorage.getItem("tearleads.local-session:other:fingerprint"),
    ).toBe("kept");
  } finally {
    reload.mockRestore();
  }
});

test(
  "encrypted backups still require the correct password and can be retried",
  async () => {
    const view = await renderBackupRestore();
    const bytes = await exportBackup(view, "test-password");
    expect(await backupFileRequiresPassword(bytes)).toBe(true);
    fireEvent.click(view.getByRole("tab", { name: "Restore" }));
    await act(async () => chooseBackup(view, bytes));
    expect(view.queryByText(/This backup is not encrypted/)).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Restore Backup" }));
    expect(view.queryByText("Enter the restore password.")).toBeTruthy();
    fireEvent.change(view.getByLabelText("Password"), {
      target: { value: "wrong-password" },
    });
    fireEvent.click(view.getByRole("button", { name: "Restore Backup" }));
    await waitFor(
      () =>
        expect(view.queryByText(/Backup password is incorrect/)).toBeTruthy(),
      BACKUP_CRYPTO_WAIT_OPTIONS,
    );
    fireEvent.change(view.getByLabelText("Password"), {
      target: { value: "test-password" },
    });
    fireEvent.click(view.getByRole("button", { name: "Restore Backup" }));
    await waitFor(
      () => expect(view.queryByText(/Backup restored:/)).toBeTruthy(),
      BACKUP_CRYPTO_WAIT_OPTIONS,
    );
  },
  BACKUP_CRYPTO_TEST_TIMEOUT_MS,
);

test("the password option is disabled while the backup is being saved", async () => {
  const gate = createDeferred();
  const view = await renderBackupRestore(gate.promise);
  try {
    fireEvent.click(view.getByRole("checkbox"));
    fireEvent.click(view.getByRole("button", { name: "Export Backup" }));
    await waitFor(() => expect(view.savedFiles).toHaveLength(1));
    expect(view.queryByText(/Encrypting backup/)).toBeNull();
    expect(view.getByRole("checkbox").hasAttribute("disabled")).toBe(true);
    expect(
      view
        .getByRole("button", { name: "Export Backup" })
        .hasAttribute("disabled"),
    ).toBe(true);
  } finally {
    await act(async () => gate.resolve());
  }
  expect(view.getByRole("checkbox").hasAttribute("disabled")).toBe(false);
});

test(
  "switching files clears stale restore data and ignores superseded file reads",
  async () => {
    const view = await renderBackupRestore();
    const plaintext = await exportBackup(view);
    const encrypted = await exportBackup(view, "password");
    fireEvent.click(view.getByRole("tab", { name: "Restore" }));
    await act(async () => chooseBackup(view, plaintext));
    expect(view.queryByLabelText("Password")).toBeNull();

    const slowFile = createDeferred<Uint8Array<ArrayBuffer>>();
    chooseBackup(view, slowFile.promise);
    fireEvent.click(view.getByRole("button", { name: "Restore Backup" }));
    expect(view.queryByText("Choose a backup file.")).toBeTruthy();
    await act(async () => chooseBackup(view, encrypted));
    await act(async () => slowFile.resolve(plaintext));
    expect(view.queryByLabelText("Password")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Restore Backup" }));
    expect(view.queryByText("Enter the restore password.")).toBeTruthy();
  },
  BACKUP_CRYPTO_TEST_TIMEOUT_MS,
);

test.each([undefined, "password"])(
  "backup progress matches encryption (password: %s)",
  async (password) => {
    const hostConfig = createIdentityManagerHostConfig();
    const { result } = renderHook(
      () => ({
        backup: useLocalBackupOperations(),
        identity: useIdentity(),
      }),
      {
        wrapper: ({ children }) => (
          <AppRuntimeProvider
            autoProvisionEnabled={false}
            hostConfig={hostConfig}
          >
            {children}
          </AppRuntimeProvider>
        ),
      },
    );
    const exportProgress: BackupProgress["phase"][] = [];
    const restoreProgress: BackupProgress["phase"][] = [];
    await act(async () => {
      await result.current.identity.generateKey();
    });
    await act(async () => {
      const backup = await result.current.backup.exportLocalBackup({
        onProgress: ({ phase }) => exportProgress.push(phase),
        password,
      });
      await result.current.backup.restoreLocalBackup({
        onProgress: ({ phase }) => restoreProgress.push(phase),
        password,
        source: createBlobByteSource(backup.bytes),
      });
    });
    expect(exportProgress).toContain("preparing");
    expect(exportProgress.includes("encrypting")).toBe(password !== undefined);
    expect(restoreProgress).toContain("preparing");
    expect(restoreProgress.includes("decrypting")).toBe(password !== undefined);
    expect(restoreProgress).toContain("restoring");
  },
  BACKUP_CRYPTO_TEST_TIMEOUT_MS,
);

test("surfaces actionable recovery guidance when backup export fails with storage full", async () => {
  const hostConfig = createIdentityManagerHostConfig().withOverrides({
    createFileSaver: () => ({
      async saveFile() {
        throw new DOMException("Origin quota exceeded", "QuotaExceededError");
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
    expect(
      view.getByText(
        "Export failed: device storage is full. Free disk space or remove large files, then try again.",
      ),
    ).toBeTruthy();
  });
});
