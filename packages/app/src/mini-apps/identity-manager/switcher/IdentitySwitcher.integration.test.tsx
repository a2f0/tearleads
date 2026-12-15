import { afterEach, expect, test } from "bun:test";
import {
  blobThumbnailNamespace,
  createMemoryBlobStore,
} from "@tearleads/client-sdk";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  confirmRecoveryKeyBackup,
  RECOVERY_KEY_BACKUP_AGREEMENT_LABEL,
} from "../../../../test/helpers/accountNamePrompt";
import { openIdentityManagerFromPane } from "../../../../test/helpers/identityPaneTestUtils";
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
const userIdPattern =
  /userId:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/u;

function collapseConsecutiveDuplicates(values: readonly string[]): string[] {
  return values.filter((value, index) => value !== values[index - 1]);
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
  await cleanupPaneTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "identity manager switches A to B and back with isolated storage and sessions",
  async () => {
    const localIdentityNamespace = `identity-switch-${crypto.randomUUID()}`;
    const baseHostConfig = createTestHostConfig({
      createLocalKeyring: createSharedMemoryLocalKeyringFactory(),
      localIdentityNamespace,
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
