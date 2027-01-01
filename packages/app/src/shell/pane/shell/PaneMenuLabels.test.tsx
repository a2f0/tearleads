import { afterEach, expect, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import {
  LauncherNavigationProvider,
  MiniAppWindow,
  useWindowStateData,
  WindowStateProvider,
} from "@tearleads/windowing";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { createFakeIndexedDb } from "../../../../test/helpers/fakeIndexedDb";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  generateIdentityAndWaitForDb,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
} from "../../../../test/helpers/pane/paneTestUtils";
import { setAccountDeletionLocked } from "../../../providers/identity/accountDeletionLock";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useLocalKeyringLock } from "../../../providers/local-keyring/LocalKeyringLockProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { PaneFooter } from "../footer/PaneFooter";

const EmptyApp = () => null;

function OpenWindows() {
  const { windows } = useWindowStateData();
  return windows.map((entry) => (
    <MiniAppWindow key={entry.id} windowId={entry.id} />
  ));
}

function LabeledLauncher() {
  const { signingKeyPair } = useIdentity();
  if (!signingKeyPair) return null;
  return (
    <WindowStateProvider>
      <LauncherNavigationProvider
        definition={{
          apps: {
            contacts: { createComponent: () => EmptyApp, title: "Contacts" },
            notes: {
              createComponent: () => EmptyApp,
              iconLabel: "Quick notes",
              title: "Notes",
            },
            "display-properties": {
              createComponent: () => EmptyApp,
              iconLabel: "Appearance",
              title: "Settings",
            },
          },
        }}
        defaultWindowEnabled={false}
        mode="windowed"
      >
        <section aria-label="Labeled launcher">
          <PaneFooter />
          <OpenWindows />
        </section>
      </LauncherNavigationProvider>
    </WindowStateProvider>
  );
}

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "start menu labels use the launcher definition without renaming windows",
  async () => {
    const view = renderPane({ children: <LabeledLauncher /> });
    await generateIdentityAndWaitForDb(view);
    const launcher = within(
      view.getByRole("region", { name: "Labeled launcher" }),
    );
    fireEvent.click(launcher.getByRole("button", { name: "Menu" }));
    expect(view.getByRole("button", { name: "Contacts" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Appearance" })).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Quick notes" }));
    await waitFor(() => {
      expect(view.getByRole("region", { name: "Notes" })).toBeTruthy();
    });
    expect(
      launcher.getByRole("button", { name: "Activate Notes window" }),
    ).toBeTruthy();
    fireEvent.click(launcher.getByRole("button", { name: "Menu" }));
    fireEvent.click(view.getByRole("button", { name: "Appearance" }));
    expect(view.getByRole("region", { name: "Settings" })).toBeTruthy();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);

function PaneDeletionLockProbe({
  onReady,
}: {
  readonly onReady: (handles: {
    readonly lock: ReturnType<typeof useLocalKeyringLock>;
    readonly tearleads: Tearleads;
  }) => void;
}) {
  const lock = useLocalKeyringLock();
  const tearleads = useTearleads();
  useEffect(() => {
    onReady({ lock, tearleads });
  }, [lock, onReady, tearleads]);
  return null;
}

test(
  "Generate Key Pair keeps the pane menu open until the keys are there",
  async () => {
    const view = renderPane({});
    fireEvent.contextMenu(view.getByRole("application"), {
      clientX: 40,
      clientY: 40,
    });
    fireEvent.click(view.getByRole("button", { name: "Generate Key Pair" }));
    const generating = view.getByRole("button", {
      name: "Generating...",
    }) as HTMLButtonElement;
    expect(generating.disabled).toBe(true);
    // Settings is offered with and without keys, so it goes with the menu.
    expect(view.getByRole("button", { name: "Settings" })).toBeTruthy();
    await waitFor(
      () => expect(view.queryByRole("button", { name: "Settings" })).toBeNull(),
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "a pane menu reopened while keys are generated says so, and stays open",
  async () => {
    const view = renderPane({});
    const open = (at: number) =>
      fireEvent.contextMenu(view.getByRole("application"), {
        clientX: at,
        clientY: at,
      });
    open(40);
    fireEvent.click(view.getByRole("button", { name: "Generate Key Pair" }));
    fireEvent.mouseDown(document.body);
    expect(view.queryByRole("button", { name: "Settings" })).toBeNull();

    open(60);
    expect(
      (view.getByRole("button", { name: "Generating..." }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    await waitFor(
      () =>
        expect(
          view.queryByRole("button", { name: "Generating..." }),
        ).toBeNull(),
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    // The keys are there, and the menu that was opened since is still open.
    expect(view.getByRole("button", { name: "Settings" })).toBeTruthy();
    expect(
      view.queryByRole("button", { name: "Generate Key Pair" }),
    ).toBeNull();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "account deletion lock disables Generate Key Pair and hides Lock in the pane menu",
  async () => {
    const originalIndexedDB = globalThis.indexedDB;
    const hadIndexedDB = "indexedDB" in globalThis;
    Reflect.set(globalThis, "indexedDB", createFakeIndexedDb());
    const handlesRef: {
      current: {
        readonly lock: ReturnType<typeof useLocalKeyringLock>;
        readonly tearleads: Tearleads;
      } | null;
    } = { current: null };

    try {
      const hostConfig = createTestHostConfig().withOverrides({
        createLocalKeyring: undefined,
        localIdentityNamespace: "pane-menu-deletion-lock-test",
      });
      const view = renderPane({
        children: (
          <PaneDeletionLockProbe
            onReady={(next) => {
              handlesRef.current = next;
            }}
          />
        ),
        hostConfig,
      });
      await waitFor(() => {
        expect(handlesRef.current?.lock.canManagePinCode).toBe(true);
      });
      const tearleads = handlesRef.current?.tearleads;
      if (!tearleads) throw new Error("Expected Tearleads SDK handle.");

      // Keyless state: Generate Key Pair is disabled while account deletion is locked.
      act(() => {
        setAccountDeletionLocked(tearleads, true);
      });
      fireEvent.contextMenu(view.getByRole("application"), {
        clientX: 40,
        clientY: 40,
      });
      const lockedGenerate = view.getByRole("button", {
        name: "Generate Key Pair",
      }) as HTMLButtonElement;
      expect(lockedGenerate.disabled).toBe(true);
      fireEvent.keyDown(document, { key: "Escape" });

      act(() => {
        setAccountDeletionLocked(tearleads, false);
      });
      await generateIdentityAndWaitForDb(view);
      await act(async () => {
        expect(await handlesRef.current?.lock.setPinCode("824913")).toBe(true);
      });

      // PIN-protected identity: Lock is shown unlocked, hidden while deletion locked.
      fireEvent.contextMenu(view.getByRole("application"), {
        clientX: 60,
        clientY: 60,
      });
      expect(
        view.getAllByRole("button", { name: "Lock" }).length,
      ).toBeGreaterThan(0);

      act(() => {
        setAccountDeletionLocked(tearleads, true);
      });
      expect(view.queryByRole("button", { name: "Lock" })).toBeNull();
    } finally {
      if (hadIndexedDB) {
        Reflect.set(globalThis, "indexedDB", originalIndexedDB);
      } else {
        Reflect.deleteProperty(globalThis, "indexedDB");
      }
    }
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
