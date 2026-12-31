import { afterEach, expect, test } from "bun:test";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { WindowStateProvider } from "@tearleads/windowing";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import { type ReactNode, useLayoutEffect, useState } from "react";
import { AppNavigationTestProvider } from "../../../../test/helpers/appNavigationTestProvider";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  generateIdentityAndWaitForDb,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
} from "../../../../test/helpers/pane/paneTestUtils";
import { createPersistedPaneStorage } from "../../../../test/helpers/persistedPaneStorage";
import { ContactsContextMenuLayer } from "../../../mini-apps/contacts/context-menu/ContactsContextMenu";
import { useContactsModel } from "../../../mini-apps/contacts/hooks/useContactsModel";
import { CONTACTS_LABELS } from "../../../mini-apps/contacts/labels";
import { MINI_APP_LAUNCHER } from "../../../mini-apps/registry";
import { MiniAppBusProvider } from "../../../mini-apps/shared/bus/bus";
import { sqliteDbNameForSigningFingerprint } from "../../../providers/db/sqliteDbName";
import {
  type EngineHostContextValue,
  useOptionalEngineHost,
} from "../../../providers/engine/EngineProvider";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { useUserSystemContainers } from "../../../providers/system-bootstrap/UserSystemContainersProvider";
import {
  ContactsProvider,
  useContacts,
} from "../../../stores/contacts/ContactsProvider";
import { getSelfContactLocalId } from "../../../stores/contacts/selfContact";
import { useDeviceFirstContainerContents } from "../../../stores/device-first/DeviceFirstProvider";

const WAIT_OPTIONS = { timeout: PANE_ASYNC_TEST_TIMEOUT_MS };
afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

type Capture = {
  contacts: ReturnType<typeof useContacts>;
  contents: ReturnType<typeof useDeviceFirstContainerContents>;
  engineClient: EngineClient | null;
  engineHost: EngineHostContextValue | null;
  model: ReturnType<typeof useContactsModel>;
  sdk: Tearleads;
  trashSlot: string | null;
};

async function readDocumentContainerId(
  client: EngineClient | null | undefined,
  localId: string,
): Promise<string | null> {
  if (!client) return null;
  const res = await client.dispatch({ method: "listAllDocuments" });
  if (res.kind !== "allDocuments") return null;
  return (
    res.result.documents.find((doc) => doc.localId === localId)?.containerId ??
    null
  );
}

function captureContactsModel() {
  const storage = createPersistedPaneStorage();
  const hostConfig = createTestHostConfig().withOverrides(
    storage.hostOverrides(),
  );
  const captured: { current: Capture | null } = { current: null };
  function Probe() {
    const sdk = useTearleads();
    const engineClient = useIdentityEngineClient();
    const engineHost = useOptionalEngineHost();
    const contacts = useContacts();
    const contents = useDeviceFirstContainerContents();
    const trashSlot =
      useUserSystemContainers().find((item) => item.kind === "trash")
        ?.systemSlot ?? null;
    const [sidebar, setSidebar] = useState<ReactNode>(null);
    const model = useContactsModel(setSidebar);
    useLayoutEffect(() => {
      captured.current = {
        contacts,
        contents,
        engineClient,
        engineHost,
        model,
        sdk,
        trashSlot,
      };
    }, [contacts, contents, engineClient, engineHost, model, sdk, trashSlot]);
    return (
      <section aria-label="Identity Contacts probe">
        {sidebar}
        <ContactsContextMenuLayer
          {...model.contextMenuState}
          editContact={model.selectContact}
          canWrite={model.canWrite}
          openImportContactRoute={model.openImportContactRoute}
          openNewContactRoute={model.openNewContactRoute}
          ready={model.ready}
        />
      </section>
    );
  }
  const view = renderPane({
    hostConfig,
    children: (
      <WindowStateProvider>
        <AppNavigationTestProvider
          defaultWindowEnabled={false}
          launcher={MINI_APP_LAUNCHER}
          mode="windowed"
        >
          <MiniAppBusProvider>
            <ContactsProvider>
              <Probe />
            </ContactsProvider>
          </MiniAppBusProvider>
        </AppNavigationTestProvider>
      </WindowStateProvider>
    ),
  });
  const activeClient = () => {
    const state = captured.current?.engineHost?.getHostSnapshot().engineState;
    return state?.status === "ready"
      ? state.client
      : captured.current?.engineClient;
  };
  return {
    activeClient,
    storage,
    view,
    current: () => {
      invariant(captured.current, "Contacts model was not committed");
      return captured.current;
    },
    openMenu: (name: string) => {
      const probe = within(
        view.getByRole("region", { name: "Identity Contacts probe" }),
      );
      fireEvent.contextMenu(probe.getByRole("button", { name }));
    },
  };
}

// Composition coverage: real providers/model/Rust SQLite, not a supplied
// identity port. This same-database generation change is not a different-account switch.
test(
  "Contacts model retires a retained removal callback after database A-B-A",
  async () => {
    const { activeClient, view, current, openMenu } = captureContactsModel();
    await generateIdentityAndWaitForDb(view);
    const sdk = current().sdk;
    const fingerprint = sdk.identity.signingFingerprint ?? "";
    const selfId = getSelfContactLocalId(fingerprint);
    await waitFor(() => {
      expect(current().model.ready).toBe(true);
      expect(current().model.selectedContactId).toBe(selfId);
    }, WAIT_OPTIONS);
    openMenu("You");
    expect(current().model.contextMenuState.canRemoveContextMenuContact).toBe(
      false,
    );
    expect(
      view
        .getByRole("button", { name: CONTACTS_LABELS.removeContactAction })
        .hasAttribute("disabled"),
    ).toBe(true);
    act(() => current().model.contextMenuState.closeContextMenu());
    const created: { id: string | null } = { id: null };
    await act(async () => {
      created.id = await current().contacts.createContact({
        firstName: "Ordinary",
      });
    });
    invariant(created.id, "Ordinary contact was not persisted");
    const id = created.id;
    await waitFor(
      () =>
        expect(
          current().contacts.entries.some((entry) => entry.id === id),
        ).toBe(true),
      WAIT_OPTIONS,
    );
    openMenu("Ordinary");
    await waitFor(
      () =>
        expect(
          current().model.contextMenuState.canRemoveContextMenuContact,
        ).toBe(true),
      WAIT_OPTIONS,
    );
    const retainedRemove =
      current().model.contextMenuState.removeContextMenuContact;
    const beforeContainerId = await readDocumentContainerId(activeClient(), id);
    invariant(beforeContainerId, "Ordinary contact has no persisted placement");
    const engineHost = current().engineHost;
    invariant(engineHost, "EngineHost is missing");
    const dbName = sqliteDbNameForSigningFingerprint(fingerprint);
    await act(async () => {
      await engineHost.close();
      await engineHost.open({
        dbName,
        key: "test",
        persistence: "memory",
        scopeKey: fingerprint,
      });
      // Invoke before yielding: no rerender may replace the retained callback.
      await retainedRemove();
    });
    // Lower store guards can prevent writes while a broken model closes its menu.
    expect(current().model.contextMenuState.contextMenu?.id).toEqual({
      kind: "contact",
      contactId: id,
    });
    expect(await readDocumentContainerId(activeClient(), id)).toBe(
      beforeContainerId,
    );
    await waitFor(
      () =>
        expect(
          current().model.contextMenuState.canRemoveContextMenuContact,
        ).toBe(true),
      WAIT_OPTIONS,
    );
    await act(async () => {
      await current().model.contextMenuState.removeContextMenuContact();
    });
    const movedContainerId = await readDocumentContainerId(activeClient(), id);
    invariant(movedContainerId, "Removed contact lost its durable record");
    expect({
      placementChanged: movedContainerId !== beforeContainerId,
      menuClosed: current().model.contextMenuState.contextMenu === null,
    }).toEqual({ placementChanged: true, menuClosed: true });
    invariant(current().trashSlot, "Trash system slot is missing");
    await waitFor(() => {
      const destination = current()
        .contents.containerStore.getSnapshot()
        .nodes.find((node) => node.id === movedContainerId);
      expect(destination?.systemSlot).toBe(current().trashSlot);
    }, WAIT_OPTIONS);
    expect(current().model.contextMenuState.contextMenu).toBeNull();
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

// The menu/store composition tests exercise the real refreshable authority.
// Here a held admission port isolates its forwarding through the real provider
// and Rust engine move, which a test-side copy of the consumer adapter cannot prove.
test.each([false, true])(
  "Contacts provider carries late removal admission (admit=%s)",
  async (admit) => {
    const { activeClient, view, current } = captureContactsModel();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let pending: Promise<void> | undefined;
    try {
      await generateIdentityAndWaitForDb(view);
      await waitFor(() => {
        expect(current().model.ready).toBe(true);
        expect(current().contacts.canWrite).toBe(true);
      }, WAIT_OPTIONS);
      let contactId: string | null = null;
      await act(async () => {
        contactId = await current().contacts.createContact({
          firstName: "Late admission",
        });
      });
      invariant(contactId, "Contact was not persisted");
      const id = contactId;
      const beforeContainerId = await readDocumentContainerId(
        activeClient(),
        id,
      );
      invariant(beforeContainerId, "Contact has no persisted placement");
      let admissions = 0;
      let settled = false;
      await act(async () => {
        pending = current()
          .contacts.removeContact(id, {
            isCurrent: () => true,
            runWhenCurrent: async (work) => {
              admissions += 1;
              entered.resolve();
              await release.promise;
              return admit ? work() : null;
            },
          })
          .then(() => {
            settled = true;
          });
        await Promise.race([
          entered.promise,
          pending.then(() => {
            throw new Error("Removal settled before caller admission");
          }),
        ]);
      });
      expect(admissions).toBe(1);
      expect(settled).toBe(false);
      expect(await readDocumentContainerId(activeClient(), id)).toBe(
        beforeContainerId,
      );
      await act(async () => {
        release.resolve();
        await pending;
      });
      expect(settled).toBe(true);
      const afterContainerId = await readDocumentContainerId(
        activeClient(),
        id,
      );
      invariant(afterContainerId, "Contact lost its durable record");
      if (!admit) {
        expect(afterContainerId).toBe(beforeContainerId);
      } else {
        expect(afterContainerId).not.toBe(beforeContainerId);
        await waitFor(() => {
          const destination = current()
            .contents.containerStore.getSnapshot()
            .nodes.find((node) => node.id === afterContainerId);
          expect(destination?.systemSlot).toBe(current().trashSlot);
        }, WAIT_OPTIONS);
      }
    } finally {
      await act(async () => {
        release.resolve();
        await pending;
      });
    }
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);
