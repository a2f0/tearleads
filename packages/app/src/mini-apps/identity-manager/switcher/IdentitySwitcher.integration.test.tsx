import { afterEach, expect, test } from "bun:test";
import {
  blobThumbnailNamespace,
  createMemoryBlobStore,
} from "@tearleads/client-sdk";
import type { WorkerRequest } from "@tearleads/sqlite-worker/types";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  confirmRecoveryKeyBackup,
  RECOVERY_KEY_BACKUP_AGREEMENT_LABEL,
} from "../../../../test/helpers/accountNamePrompt";
import { openIdentityManagerFromPane } from "../../../../test/helpers/identityPaneTestUtils";
import { MockWorker } from "../../../../test/helpers/mockWorker";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  createSharedMemoryLocalKeyringFactory,
  createTestHostConfig,
  generateIdentityAndWaitForDb,
  getPanePublicKey,
  getPaneStatusText,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
  waitForPersistedPaneLocalIdentity,
} from "../../../../test/helpers/paneTestUtils";
import { compactIdentifier } from "../sessions/IdentityManagerSessionDisplay";

// A menu renders its options after the click; under CI load that can lag.
const MENU_OPTION_TIMEOUT_MS = 10_000;

const initializedDatabaseNames: string[] = [];
const initializedBlobNamespaces: string[] = [];
let workerConstructionCount = 0;
const userIdPattern =
  /userId:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/u;

function collapseConsecutiveDuplicates(values: readonly string[]): string[] {
  return values.filter((value, index) => value !== values[index - 1]);
}

class RecordingMockWorker extends MockWorker {
  constructor(...args: ConstructorParameters<typeof MockWorker>) {
    super(...args);
    workerConstructionCount += 1;
  }

  protected override onRequest(message: WorkerRequest) {
    if (message.method === "init") {
      initializedDatabaseNames.push(message.params.dbName);
    }
  }
}

async function registerCurrentIdentity(
  view: ReturnType<typeof renderPane>,
  identityManager: ReturnType<typeof within>,
): Promise<string> {
  const register = await identityManager.findByRole("button", {
    name: "Register",
  });
  fireEvent.click(register);
  let userId = "";
  await waitFor(
    () => {
      userId = userIdPattern.exec(getPaneStatusText(view))?.[1] ?? "";
      expect(userId).not.toBe("");
      // Session persistence precedes registration's remaining bootstrap work.
      // Wait for its busy state to clear before clicking the identity menu.
      expect(
        identityManager
          .getByRole("combobox", { name: "Identities" })
          .hasAttribute("disabled"),
      ).toBe(false);
    },
    { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
  );
  return userId;
}

async function waitForPersistedSession(
  localIdentityNamespace: string,
  signingFingerprint: string,
): Promise<void> {
  const storageKey =
    `tearleads.local-session:${localIdentityNamespace}.left:` +
    signingFingerprint;
  await waitFor(
    () => expect(globalThis.localStorage.getItem(storageKey)).not.toBeNull(),
    { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
  );
}

afterEach(async () => {
  initializedDatabaseNames.length = 0;
  initializedBlobNamespaces.length = 0;
  workerConstructionCount = 0;
  await cleanupPaneTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "identity manager switches A to B and back with isolated storage and sessions",
  async () => {
    const localIdentityNamespace = `identity-switch-${crypto.randomUUID()}`;
    const baseHostConfig = createTestHostConfig({
      createLocalKeyring: createSharedMemoryLocalKeyringFactory(),
      localIdentityNamespace,
      workerConstructor: RecordingMockWorker,
    });
    const baseCreateEngineClient = baseHostConfig.createEngineClient;
    if (!baseCreateEngineClient) {
      throw new Error("Expected default test createEngineClient.");
    }
    const hostConfig = baseHostConfig.withOverrides({
      createBlobStore: (namespace) => {
        initializedBlobNamespaces.push(namespace);
        return createMemoryBlobStore();
      },
      createEngineClient: (options) => {
        initializedDatabaseNames.push(options.dbName);
        return baseCreateEngineClient(options);
      },
    });
    const view = renderPane({ hostConfig });

    await generateIdentityAndWaitForDb(view);
    await waitForPersistedPaneLocalIdentity(localIdentityNamespace);
    const identityA = getPanePublicKey(view);
    const identityManagerWindow = await openIdentityManagerFromPane(view);
    const identityManager = within(identityManagerWindow);
    const userA = await registerCurrentIdentity(view, identityManager);
    await waitForPersistedSession(localIdentityNamespace, identityA);

    fireEvent.click(
      identityManager.getByRole("combobox", { name: "Identities" }),
    );
    fireEvent.click(
      await identityManager.findByText(
        "New Identity",
        {},
        { timeout: MENU_OPTION_TIMEOUT_MS },
      ),
    );

    let identityB = "";
    await waitFor(
      () => {
        expect(getPaneStatusText(view)).toMatch(/sqlite worker:\s*ready/u);
        identityB = getPanePublicKey(view);
        expect(identityB).not.toBe(identityA);
      },
      { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
    );
    // The new identity holds Identity Manager until its recovery key is
    // backed up, and only the typed agreement releases it.
    await identityManager.findByRole("heading", {
      name: "Back up your recovery key",
    });
    expect(
      identityManager.queryByRole("combobox", { name: "Identities" }),
    ).toBeNull();
    const agree = identityManager.getByRole("button", { name: "Continue" });
    expect(agree.hasAttribute("disabled")).toBe(true);
    fireEvent.change(
      identityManager.getByLabelText(RECOVERY_KEY_BACKUP_AGREEMENT_LABEL),
      { target: { value: "i agree" } },
    );
    expect(agree.hasAttribute("disabled")).toBe(true);
    await confirmRecoveryKeyBackup(identityManagerWindow);
    const userB = await registerCurrentIdentity(view, identityManager);
    expect(userB).not.toBe(userA);
    await waitForPersistedSession(localIdentityNamespace, identityB);
    fireEvent.click(
      identityManager.getByRole("combobox", { name: "Identities" }),
    );
    fireEvent.click(
      await identityManager.findByRole(
        "option",
        { name: compactIdentifier(identityA) },
        { timeout: MENU_OPTION_TIMEOUT_MS },
      ),
    );

    await waitFor(
      () => {
        expect(getPaneStatusText(view)).toMatch(/sqlite worker:\s*ready/u);
        expect(getPanePublicKey(view)).toBe(identityA);
        expect(getPaneStatusText(view)).toContain(`userId: ${userA}`);
      },
      { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
    );

    expect(collapseConsecutiveDuplicates(initializedDatabaseNames)).toEqual([
      `/app-identity-${identityA}.db`,
      `/app-identity-${identityB}.db`,
      `/app-identity-${identityA}.db`,
    ]);
    // Each identity opens its attachment namespace and its thumbnail one.
    expect(collapseConsecutiveDuplicates(initializedBlobNamespaces)).toEqual([
      identityA,
      blobThumbnailNamespace(identityA),
      identityB,
      blobThumbnailNamespace(identityB),
      identityA,
      blobThumbnailNamespace(identityA),
    ]);
    view.unmount();
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);

test(
  "reuseDatabaseWorker reuses one worker across an identity switch",
  async () => {
    // On a WebView shell constructing a SECOND worker fails, so switching to a
    // new identity must reuse the first identity's worker (close its database +
    // re-init the same worker onto the new one) rather than tearing it down and
    // building a new one. Assert exactly that: creating a second identity opens a
    // second database but does NOT construct a second worker.
    const localIdentityNamespace = `identity-reuse-${crypto.randomUUID()}`;
    const hostConfig = createTestHostConfig({
      createLocalKeyring: createSharedMemoryLocalKeyringFactory(),
      localIdentityNamespace,
      reuseDatabaseWorker: true,
      workerConstructor: RecordingMockWorker,
    }).withOverrides({ createBlobStore: () => createMemoryBlobStore() });
    const view = renderPane({ engineRuntimeMode: "legacy", hostConfig });

    await generateIdentityAndWaitForDb(view);
    await waitForPersistedPaneLocalIdentity(localIdentityNamespace);
    const identityA = getPanePublicKey(view);
    const workerCountAfterFirstIdentity = workerConstructionCount;
    expect(workerCountAfterFirstIdentity).toBeGreaterThan(0);

    const identityManagerWindow = await openIdentityManagerFromPane(view);
    const identityManager = within(identityManagerWindow);
    fireEvent.click(
      identityManager.getByRole("combobox", { name: "Identities" }),
    );
    fireEvent.click(
      await identityManager.findByText(
        "New Identity",
        {},
        { timeout: MENU_OPTION_TIMEOUT_MS },
      ),
    );

    let identityB = "";
    await waitFor(
      () => {
        expect(getPaneStatusText(view)).toMatch(/sqlite worker:\s*ready/u);
        identityB = getPanePublicKey(view);
        expect(identityB).not.toBe(identityA);
      },
      { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
    );

    // The second identity opened its own database on the SAME worker...
    expect(collapseConsecutiveDuplicates(initializedDatabaseNames)).toEqual([
      `/app-identity-${identityA}.db`,
      `/app-identity-${identityB}.db`,
    ]);
    // ...and no additional worker was constructed for it.
    expect(workerConstructionCount).toBe(workerCountAfterFirstIdentity);
    view.unmount();
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);
