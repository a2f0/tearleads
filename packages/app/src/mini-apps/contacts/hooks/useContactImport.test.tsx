import { afterEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useState,
} from "react";
import { createMiniApps } from "../../../../test/helpers/miniAppBusFixtures";
import { MiniAppBusDesktop } from "../../../../test/helpers/miniAppBusWindows";
import { useMiniAppBusActions } from "../../shared/bus/bus";
import { useImportContactMessage } from "./useContactImport";

// Records each import call and hands back a promise the test resolves manually,
// so we can hold one import "in flight" while a second message arrives.
const importedUserIds: string[] = [];
const importResolvers: Array<(contactId: string | null) => void> = [];

function importContactByUserId(userId: string): Promise<string | null> {
  importedUserIds.push(userId);
  return new Promise((resolve) => {
    importResolvers.push(resolve);
  });
}

// Lets a test hold the shared submit flag as if a manual dialog import were in
// flight, independent of any background import.
const ManualSubmittingContext = createContext(false);

function ManualSubmittingHarness({ children }: PropsWithChildren) {
  const [manualSubmitting, setManualSubmitting] = useState(false);
  return (
    <ManualSubmittingContext.Provider value={manualSubmitting}>
      <button onClick={() => setManualSubmitting(true)} type="button">
        Begin manual import
      </button>
      <button onClick={() => setManualSubmitting(false)} type="button">
        End manual import
      </button>
      {children}
    </ManualSubmittingContext.Provider>
  );
}

// Mirror the real import core, which flips the store's shared isSubmitting flag
// for the duration of each import. The hook gates the queue on that flag, which
// here is the background import OR a simulated manual import.
function ContactsProbe() {
  const manualSubmitting = useContext(ManualSubmittingContext);
  const [backgroundSubmitting, setBackgroundSubmitting] = useState(false);
  const importAndTrackSubmitting = useCallback(async (userId: string) => {
    setBackgroundSubmitting(true);
    try {
      return await importContactByUserId(userId);
    } finally {
      setBackgroundSubmitting(false);
    }
  }, []);
  useImportContactMessage({
    importContactByUserId: importAndTrackSubmitting,
    isImportReady: true,
    isSubmitting: backgroundSubmitting || manualSubmitting,
  });
  return <div>Contacts Ready</div>;
}

function ImportButtons() {
  const { openMiniApp } = useMiniAppBusActions();
  const importUser = (userId: string) =>
    openMiniApp({
      appId: "contacts",
      message: { appId: "contacts", type: "import-contact", userId },
      position: { x: 10, y: 10 },
    });
  return (
    <>
      {["user-1", "user-2", "user-3"].map((userId) => (
        <button key={userId} onClick={() => importUser(userId)} type="button">
          Import {userId}
        </button>
      ))}
    </>
  );
}

afterEach(() => {
  cleanup();
  importedUserIds.length = 0;
  importResolvers.length = 0;
});

function renderImports() {
  const view = render(
    <ManualSubmittingHarness>
      <MiniAppBusDesktop apps={createMiniApps(undefined, ContactsProbe)}>
        <ImportButtons />
      </MiniAppBusDesktop>
    </ManualSubmittingHarness>,
  );
  return {
    press: (name: string) =>
      fireEvent.click(view.getByRole("button", { name })),
    view,
  };
}

/** Completes the import that started in this position. */
async function finishImport(index: number): Promise<void> {
  await act(async () => {
    importResolvers[index]?.(`contact-${index + 1}`);
  });
}

async function waitForImports(...userIds: string[]): Promise<void> {
  await waitFor(() => expect(importedUserIds).toEqual(userIds));
}

test("a message arriving mid-import is processed once the import completes", async () => {
  const { press } = renderImports();

  // First import starts and is left in flight.
  press("Import user-1");
  await waitForImports("user-1");

  // Second message arrives while the first import is still pending. It must be
  // queued, not started, and not lost.
  press("Import user-2");
  expect(importedUserIds).toEqual(["user-1"]);

  // Completing the first import releases the queued message.
  await finishImport(0);
  await waitForImports("user-1", "user-2");
});

test("multiple messages queued during an import are all processed in order", async () => {
  const { press } = renderImports();

  // First import starts; two more messages arrive while it is in flight.
  press("Import user-1");
  await waitForImports("user-1");
  press("Import user-2");
  press("Import user-3");
  expect(importedUserIds).toEqual(["user-1"]);

  // Draining the queue processes both queued messages, in arrival order.
  await finishImport(0);
  await waitForImports("user-1", "user-2");
  await finishImport(1);
  await waitForImports("user-1", "user-2", "user-3");
});

test("a message waits while a manual import holds the shared submit flag", async () => {
  const { press, view } = renderImports();

  // Simulate a manual dialog import already in flight, then a background message
  // arrives. The queued import must not run while the shared flag is held.
  press("Begin manual import");
  press("Import user-1");
  await waitFor(() => expect(view.getByText("Contacts Ready")).toBeTruthy());
  // Flush effects so a missing gate would have imported user-1 by now.
  await act(async () => {});
  expect(importedUserIds).toEqual([]);

  // Releasing the manual import lets the queued message drain.
  press("End manual import");
  await waitForImports("user-1");
});

test("consecutive duplicate user ids both import", async () => {
  const { press } = renderImports();

  // Import the same user twice: the first runs, the second queues behind it and
  // must still run once the first completes — the queue must not stall on a
  // repeated id.
  press("Import user-1");
  await waitForImports("user-1");
  press("Import user-1");
  expect(importedUserIds).toEqual(["user-1"]);

  await finishImport(0);
  await waitForImports("user-1", "user-1");
});
