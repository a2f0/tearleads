import { afterEach, expect, test } from "bun:test";
import {
  useWindowSidebar,
  WindowSidebarProvider,
  WindowStateProvider,
} from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { AppNavigationTestProvider } from "../../../test/helpers/appNavigationTestProvider";
import { HostBack } from "../../../test/helpers/documentRowHost";
import {
  bootRealEngineAppRuntime,
  upsertEngineTestContainer,
} from "../../../test/helpers/engine/rustEngineStoreTestHarness";
import { createMiniApps } from "../../../test/helpers/miniAppBusFixtures";
import { writersInAttribution } from "../../../test/helpers/rowWriters";
import { WithWindowToolbar } from "../../../test/helpers/windowToolbarProbe";
import { CONTACT_ADDRESS_ROW_TYPE } from "../../document-types/contact/contactAddressModel";
import { useUserSystemContainers } from "../../providers/system-bootstrap/UserSystemContainersProvider";
import {
  ContactsProvider,
  useContacts,
} from "../../stores/contacts/ContactsProvider";
import { MiniAppBusProvider } from "../shared/bus/bus";
import { Contacts } from "./Contacts";

const CONTACTS_ID = "66666666-6666-4666-8666-666666666666";

afterEach(cleanup);

/** Contacts on the real engine, open for user-alice. */
async function openContacts() {
  const captured: {
    contacts: ReturnType<typeof useContacts> | null;
    slot: string | null;
  } = { contacts: null, slot: null };
  function Probe() {
    captured.contacts = useContacts();
    captured.slot =
      useUserSystemContainers().find(({ kind }) => kind === "contacts")
        ?.systemSlot ?? null;
    return <nav>{useWindowSidebar().sidebar}</nav>;
  }
  const booted = await bootRealEngineAppRuntime({
    children: (
      <ContactsProvider>
        <WindowStateProvider>
          <AppNavigationTestProvider
            launcher={{ apps: createMiniApps(() => null) }}
            mode="windowed"
          >
            <MiniAppBusProvider>
              <WindowSidebarProvider>
                <WithWindowToolbar>
                  <HostBack />
                  <Probe />
                  <Contacts />
                </WithWindowToolbar>
              </WindowSidebarProvider>
            </MiniAppBusProvider>
          </AppNavigationTestProvider>
        </WindowStateProvider>
      </ContactsProvider>
    ),
    runtimePeerSeed: "contact-address-writers-peer",
  });
  await waitFor(() => expect(captured.slot).toBeString());
  await act(async () => {
    await upsertEngineTestContainer(booted.client, {
      displayName: "Contacts",
      id: CONTACTS_ID,
      organizationId: booted.organizationId,
      parentId: booted.rootContainerId,
      systemSlot: captured.slot ?? "",
    });
    booted.tearleads.session.setContext({
      authToken: null,
      containerId: booted.rootContainerId,
      defaultOrganizationId: booted.organizationId,
      isAuthenticated: false,
      organizationId: booted.organizationId,
      userId: "user-alice",
    });
  });
  await waitFor(() => expect(captured.contacts?.canWrite).toBe(true), {
    timeout: 10_000,
  });
  return booted;
}

async function openAddress(address: string) {
  fireEvent.click(
    within(await screen.findByRole("group", { name: address })).getByRole(
      "button",
      { name: "Details / attribution" },
    ),
  );
  return screen.findByRole("region", {
    name: `Katherine: ${address} — attribution`,
  });
}

/** What the attribution of an address says after the times: created, updated. */
async function shownWriters(address: string) {
  const detail = await openAddress(address);
  const shown = writersInAttribution(detail);
  fireEvent.click(screen.getByRole("button", { name: "Back to Contact" }));
  return shown;
}

test.each([
  { documentId: undefined, own: " by you" },
  { documentId: "remote-contact", own: "" },
])(
  "an address names the reader only while its contact is unsent: %o",
  async ({ documentId, own }) => {
    const { client, unmount } = await openContacts();
    try {
      const localId = "contact-katherine";
      await act(async () => {
        await client.dispatch({
          method: "openDocumentSession",
          params: {
            containerId: CONTACTS_ID,
            createIfMissing: true,
            documentKind: "contact",
            initialFields: { firstName: "Katherine" },
            localId,
            ...(documentId ? { documentId } : {}),
          },
        });
        // Any writer of the contact can put any name into its rows.
        for (const userId of ["user-alice", "user-bob"]) {
          await client.dispatch({
            method: "applyDocumentSessionEdit",
            params: {
              edit: {
                fields: { label: userId, recordType: CONTACT_ADDRESS_ROW_TYPE },
                kind: "upsertRow",
                replaceAllFields: true,
                rowId: `row-of-${userId}`,
                userId,
              },
              localId,
            },
          });
        }
      });
      const list = within(screen.getByRole("navigation"));
      fireEvent.click(await list.findByText(/Katherine/u));
      expect(await shownWriters("user-alice")).toEqual([own, own]);
      expect(await shownWriters("user-bob")).toEqual(["", ""]);

      // Editing the contact from the list shows the contact again.
      const open = await openAddress("user-bob");
      fireEvent.contextMenu(list.getByText(/Katherine/u));
      fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
      await screen.findByRole("textbox", { name: "Nickname" });
      expect(open.isConnected).toBe(false);
    } finally {
      unmount();
    }
  },
  30_000,
);
