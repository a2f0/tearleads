import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type EngineSliceStateMap,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import {
  closeMemoryEngineHost,
  createSliceHostConfig,
  createSliceSnapshotTransport,
  EngineSliceProviders,
  openMemoryEngineHost,
  stubDeviceFirstContainerContents,
} from "../../../test/helpers/engine/engineSliceTestHarness";
import {
  type EngineHostContextValue,
  useOptionalEngineHost,
} from "../../providers/engine/EngineProvider";
import * as UserSystemContainers from "../../providers/system-bootstrap/UserSystemContainersProvider";
import { ContactsProvider, useContacts } from "./ContactsProvider";
import type { ContactsStore } from "./contactStore";
import * as ContactsStoreHook from "./useContactsStoreForContainer";

const restorers: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) {
    restore();
  }
});

function createLegacyContactsStoreStub(
  getSnapshot: () => ReturnType<ContactsStore["getSnapshot"]>,
): ContactsStore {
  const unused = async () => undefined;
  return {
    addContactAddress: unused,
    createContact: unused,
    ensureSelfContact: unused,
    getContactDocumentStore: unused,
    getSnapshot,
    importVerifiedUser: unused,
    removeContact: unused,
    removeContactAddress: unused,
    subscribe: () => () => undefined,
    updateContact: unused,
    updateContactAddress: unused,
    updateRuntime: unused,
  } as unknown as ContactsStore;
}

function stubContactsLegacyProviders(input: {
  readonly contactsStore: ContactsStore;
  readonly getContainerSnapshot: () => unknown;
  readonly systemContainers: ReturnType<
    typeof UserSystemContainers.useUserSystemContainers
  >;
}): void {
  stubDeviceFirstContainerContents(input.getContainerSnapshot, restorers);
  const sysContainersSpy = spyOn(
    UserSystemContainers,
    "useUserSystemContainers",
  ).mockReturnValue(input.systemContainers);
  const contactsStoreSpy = spyOn(
    ContactsStoreHook,
    "useContactsStoreForContainer",
  ).mockReturnValue(input.contactsStore);
  restorers.push(
    () => sysContainersSpy.mockRestore(),
    () => contactsStoreSpy.mockRestore(),
  );
}

function renderContactsSliceProbe(
  hostConfig: ReturnType<typeof createSliceHostConfig>,
) {
  const captured: {
    contacts: ReturnType<typeof useContacts> | null;
    host: EngineHostContextValue | null;
  } = { contacts: null, host: null };

  function Probe() {
    captured.host = useOptionalEngineHost();
    captured.contacts = useContacts();
    return null;
  }

  const view = render(
    <EngineSliceProviders hostConfig={hostConfig}>
      <ContactsProvider>
        <Probe />
      </ContactsProvider>
    </EngineSliceProviders>,
  );
  return { captured, view };
}

test("ContactsProvider consumes live Rust contacts slice with push invalidations and falls back when closed", async () => {
  let revision = 1;
  let contacts: EngineSliceStateMap["contacts"]["contacts"] = [
    {
      birthday: "1990-05-10",
      containerId: null,
      documentId: "remote-contact-1",
      effectiveAccessLevel: null,
      encapsulationPublicKey: "enc-key-1",
      firstName: "Ada",
      isSelf: false,
      lastName: "Lovelace",
      localId: "contact-1",
      nickname: "Ada",
      updatedAt: "2026-01-01T00:00:00Z",
      userId: "user-ada",
    },
  ];
  const requestedContainerIds: Array<string | undefined> = [];
  const { invalidate, transport } = createSliceSnapshotTransport(
    "contacts",
    (params) => {
      requestedContainerIds.push(params?.containerId);
      return { revision, slice: "contacts", state: { contacts } };
    },
  );

  const contactsSystemSlot =
    "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const legacyContainerSnapshot = {
    nodes: [
      {
        id: "root",
        kind: "container" as const,
        name: "/",
        organizationId: "org-1",
        parentId: null,
        syncState: syncedContainerDocumentObjectSyncState,
      },
      {
        effectiveAccessLevel: "write" as const,
        id: "contacts-folder",
        kind: "container" as const,
        name: "Contacts",
        organizationId: null,
        parentId: null,
        syncState: syncedContainerDocumentObjectSyncState,
        systemSlot: contactsSystemSlot,
      },
    ],
    ready: true,
  };
  const legacyContactsSnapshot = {
    entries: [
      {
        canWrite: true,
        encapsulationPublicKey: null,
        firstName: "Legacy",
        id: "legacy-1",
        isSelf: false,
        lastName: "Contact",
        nickname: "",
        userId: null,
      },
    ],
    ready: true,
  };

  stubContactsLegacyProviders({
    contactsStore: createLegacyContactsStoreStub(() => legacyContactsSnapshot),
    getContainerSnapshot: () => legacyContainerSnapshot,
    systemContainers: [
      {
        icon: "users",
        kind: "contacts",
        name: "Contacts",
        systemSlot: contactsSystemSlot,
      } as never,
    ],
  });

  const hostConfig = createSliceHostConfig(transport);
  const { captured, view } = renderContactsSliceProbe(hostConfig);

  // Legacy mode: engine closed, legacy contacts render.
  expect(captured.contacts?.engineSlice).toBeNull();
  expect(captured.contacts?.entries.map((entry) => entry.firstName)).toEqual([
    "Legacy",
  ]);

  await openMemoryEngineHost(captured.host, "contacts-slice-test");

  await waitFor(() => {
    expect(captured.contacts?.engineSlice?.status).toBe("ready");
    expect(captured.contacts?.entries.map((entry) => entry.firstName)).toEqual([
      "Ada",
    ]);
  });
  expect(requestedContainerIds.at(-1)).toBe("contacts-folder");
  expect(captured.contacts?.canWrite).toBe(true);
  expect(captured.contacts?.entries[0]).toMatchObject({
    birthday: "1990-05-10",
    canWrite: true,
    documentId: "remote-contact-1",
    encapsulationPublicKey: "enc-key-1",
    firstName: "Ada",
    id: "contact-1",
    isSelf: false,
    lastName: "Lovelace",
    nickname: "Ada",
    userId: "user-ada",
  });

  // Push invalidation refreshes live contacts reactively.
  revision = 2;
  contacts = [
    ...contacts,
    {
      birthday: "",
      containerId: null,
      documentId: "remote-contact-2",
      effectiveAccessLevel: "read",
      encapsulationPublicKey: null,
      firstName: "Grace",
      isSelf: true,
      lastName: "Hopper",
      localId: "contact-2",
      nickname: "",
      updatedAt: "2026-01-02T00:00:00Z",
      userId: "user-grace",
    },
  ];
  act(() => {
    invalidate();
  });

  await waitFor(() => {
    expect(captured.contacts?.engineSlice?.revision).toBe(2);
    expect(captured.contacts?.entries.map((entry) => entry.firstName)).toEqual([
      "Ada",
      "Grace",
    ]);
  });
  // One contact shared for reading does not lock the others.
  expect(captured.contacts?.canWrite).toBe(true);
  expect(captured.contacts?.entries.map((entry) => entry.canWrite)).toEqual([
    true,
    false,
  ]);

  // Closing the Rust engine seamlessly falls back to legacy contacts.
  await closeMemoryEngineHost(captured.host);
  expect(captured.contacts?.engineSlice).toBeNull();
  expect(captured.contacts?.entries.map((entry) => entry.firstName)).toEqual([
    "Legacy",
  ]);

  view.unmount();
});

test("ContactsProvider fails closed read-only when legacy store is unready and avoids unfiltered queries on ready legacy tree without Contacts", async () => {
  let sliceQueries = 0;
  const { transport } = createSliceSnapshotTransport("contacts", () => {
    sliceQueries += 1;
    return {
      revision: 1,
      slice: "contacts",
      state: {
        contacts: [
          {
            birthday: "",
            containerId: null,
            documentId: "doc-ro",
            effectiveAccessLevel: null,
            encapsulationPublicKey: null,
            firstName: "ReadOnly",
            isSelf: false,
            lastName: "Contact",
            localId: "contact-ro",
            nickname: "",
            updatedAt: "2026-01-01T00:00:00Z",
            userId: null,
          },
        ],
      },
    };
  });

  let containerSnapshot = {
    nodes: [
      {
        id: "root",
        kind: "container" as const,
        name: "/",
        organizationId: "org-1",
        parentId: null,
        syncState: syncedContainerDocumentObjectSyncState,
      },
    ],
    ready: true,
  };
  const unreadyContactsSnapshot = { entries: [], ready: false };

  stubContactsLegacyProviders({
    contactsStore: createLegacyContactsStoreStub(() => unreadyContactsSnapshot),
    getContainerSnapshot: () => containerSnapshot,
    systemContainers: [],
  });

  const hostConfig = createSliceHostConfig(transport);

  // Case 1: Ready legacy tree with NO Contacts container -> never queries unfiltered.
  const first = renderContactsSliceProbe(hostConfig);
  await openMemoryEngineHost(first.captured.host, "contacts-no-slot-test");
  expect(sliceQueries).toBe(0);
  expect(first.captured.contacts?.engineSlice).toBeNull();
  first.view.unmount();

  // Case 2: Rust-engine mode (legacy tree unready, legacy ContactsStore unready) ->
  // Rust contacts render but fail closed read-only (`canWrite: false`).
  containerSnapshot = { nodes: [], ready: false };
  const second = renderContactsSliceProbe(hostConfig);
  await openMemoryEngineHost(
    second.captured.host,
    "contacts-rust-readonly-test",
  );
  await waitFor(() => {
    expect(second.captured.contacts?.engineSlice?.status).toBe("ready");
    expect(second.captured.contacts?.entries.map((e) => e.firstName)).toEqual([
      "ReadOnly",
    ]);
  });
  expect(second.captured.contacts?.canWrite).toBe(false);
  expect(second.captured.contacts?.entries[0]?.canWrite).toBe(false);
  second.view.unmount();
});
