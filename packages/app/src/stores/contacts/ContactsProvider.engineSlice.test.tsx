import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type ContainerContentsStore,
  createEngineClient,
  type EngineSliceSnapshot,
  type EngineSliceStateMap,
  type EngineTransport,
  type EngineTransportPushHandlers,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "../../providers/engine/EngineProvider";
import { AppCapabilitiesProvider } from "../../providers/host/AppCapabilitiesProvider";
import { AppHostConfigProvider } from "../../providers/host/AppHostConfigProvider";
import { LocalKeyringLockProvider } from "../../providers/local-keyring/LocalKeyringLockProvider";
import { LogProvider } from "../../providers/logging/LogProvider";
import { TearleadsProvider } from "../../providers/sdk/TearleadsProvider";
import * as UserSystemContainers from "../../providers/system-bootstrap/UserSystemContainersProvider";
import * as DeviceFirstProvider from "../device-first/DeviceFirstProvider";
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
  let pushHandlers: EngineTransportPushHandlers | null = null;

  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (
        command.method === "getSliceSnapshot" &&
        command.slice === "contacts"
      ) {
        requestedContainerIds.push(command.params?.containerId);
        const snapshot: EngineSliceSnapshot<"contacts"> = {
          revision,
          slice: "contacts",
          state: { contacts },
        };
        return { kind: "sliceSnapshot", snapshot };
      }
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      pushHandlers = handlers;
      return () => {
        pushHandlers = null;
      };
    },
  };

  const contactsSystemSlot =
    "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const unused = async () => undefined;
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
  const legacyContainerStore = {
    ensureSystemContainer: unused,
    getSnapshot: () => legacyContainerSnapshot,
    subscribe: () => () => undefined,
  } as unknown as ContainerContentsStore;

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
  const legacyContactsStore = {
    addContactAddress: unused,
    createContact: unused,
    ensureSelfContact: unused,
    getContactDocumentStore: unused,
    getSnapshot: () => legacyContactsSnapshot,
    importVerifiedUser: unused,
    removeContact: unused,
    removeContactAddress: unused,
    subscribe: () => () => undefined,
    updateContact: unused,
    updateContactAddress: unused,
    updateRuntime: unused,
  } as unknown as ContactsStore;

  const deviceFirstSpy = spyOn(
    DeviceFirstProvider,
    "useDeviceFirstContainerContents",
  ).mockReturnValue({
    containerStore: legacyContainerStore,
    documentIndexes: {} as never,
    reconciler: {} as never,
    runtime: {} as never,
    view: {} as never,
  });
  const sysContainersSpy = spyOn(
    UserSystemContainers,
    "useUserSystemContainers",
  ).mockReturnValue([
    {
      icon: "users",
      kind: "contacts",
      name: "Contacts",
      systemSlot: contactsSystemSlot,
    } as never,
  ]);
  const contactsStoreSpy = spyOn(
    ContactsStoreHook,
    "useContactsStoreForContainer",
  ).mockReturnValue(legacyContactsStore);
  restorers.push(
    () => deviceFirstSpy.mockRestore(),
    () => sysContainersSpy.mockRestore(),
    () => contactsStoreSpy.mockRestore(),
  );

  const captured: {
    contacts: ReturnType<typeof useContacts> | null;
    host: EngineHostContextValue | null;
  } = {
    contacts: null,
    host: null,
  };

  function Probe() {
    captured.host = useOptionalEngineHost();
    captured.contacts = useContacts();
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => createEngineClient(transport),
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <AppCapabilitiesProvider>
        <LocalKeyringLockProvider>
          <LogProvider>
            <TearleadsProvider>
              <EngineProvider>
                <ContactsProvider>
                  <Probe />
                </ContactsProvider>
              </EngineProvider>
            </TearleadsProvider>
          </LogProvider>
        </LocalKeyringLockProvider>
      </AppCapabilitiesProvider>
    </AppHostConfigProvider>,
  );

  // Legacy mode: engine closed, legacy contacts render.
  expect(captured.contacts?.engineSlice).toBeNull();
  expect(captured.contacts?.entries.map((entry) => entry.firstName)).toEqual([
    "Legacy",
  ]);

  await act(async () => {
    await captured.host?.open({
      dbName: "contacts-slice-test",
      key: "k",
      persistence: "memory",
      scopeKey: "alice",
    });
  });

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
    pushHandlers?.onInvalidateSlices?.(["contacts"]);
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
  await act(async () => {
    await captured.host?.close();
  });
  expect(captured.contacts?.engineSlice).toBeNull();
  expect(captured.contacts?.entries.map((entry) => entry.firstName)).toEqual([
    "Legacy",
  ]);

  view.unmount();
});

test("ContactsProvider fails closed read-only when legacy store is unready and avoids unfiltered queries on ready legacy tree without Contacts", async () => {
  let sliceQueries = 0;
  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (
        command.method === "getSliceSnapshot" &&
        command.slice === "contacts"
      ) {
        sliceQueries += 1;
        const snapshot: EngineSliceSnapshot<"contacts"> = {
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
        return { kind: "sliceSnapshot", snapshot };
      }
      return { kind: "closed" };
    },
    subscribePushEvents: () => () => undefined,
  };

  const unused = async () => undefined;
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
  const legacyContainerStore = {
    ensureSystemContainer: unused,
    getSnapshot: () => containerSnapshot,
    subscribe: () => () => undefined,
  } as unknown as ContainerContentsStore;
  const legacyContactsStore = {
    addContactAddress: unused,
    createContact: unused,
    ensureSelfContact: unused,
    getContactDocumentStore: unused,
    getSnapshot: () => unreadyContactsSnapshot,
    importVerifiedUser: unused,
    removeContact: unused,
    removeContactAddress: unused,
    subscribe: () => () => undefined,
    updateContact: unused,
    updateContactAddress: unused,
    updateRuntime: unused,
  } as unknown as ContactsStore;

  const deviceFirstSpy = spyOn(
    DeviceFirstProvider,
    "useDeviceFirstContainerContents",
  ).mockReturnValue({
    containerStore: legacyContainerStore,
    documentIndexes: {} as never,
    reconciler: {} as never,
    runtime: {} as never,
    view: {} as never,
  });
  const sysContainersSpy = spyOn(
    UserSystemContainers,
    "useUserSystemContainers",
  ).mockReturnValue([]);
  const contactsStoreSpy = spyOn(
    ContactsStoreHook,
    "useContactsStoreForContainer",
  ).mockReturnValue(legacyContactsStore);
  restorers.push(
    () => deviceFirstSpy.mockRestore(),
    () => sysContainersSpy.mockRestore(),
    () => contactsStoreSpy.mockRestore(),
  );

  const captured: {
    contacts: ReturnType<typeof useContacts> | null;
    host: EngineHostContextValue | null;
  } = { contacts: null, host: null };

  function Probe() {
    captured.host = useOptionalEngineHost();
    captured.contacts = useContacts();
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => createEngineClient(transport),
    wsUrl: "ws://localhost:3001/events",
  });

  // Case 1: Ready legacy tree with NO Contacts container -> never queries unfiltered.
  const view1 = render(
    <AppHostConfigProvider value={hostConfig}>
      <AppCapabilitiesProvider>
        <LocalKeyringLockProvider>
          <LogProvider>
            <TearleadsProvider>
              <EngineProvider>
                <ContactsProvider>
                  <Probe />
                </ContactsProvider>
              </EngineProvider>
            </TearleadsProvider>
          </LogProvider>
        </LocalKeyringLockProvider>
      </AppCapabilitiesProvider>
    </AppHostConfigProvider>,
  );
  await act(async () => {
    await captured.host?.open({
      dbName: "contacts-no-slot-test",
      key: "k",
      persistence: "memory",
      scopeKey: "alice",
    });
  });
  expect(sliceQueries).toBe(0);
  expect(captured.contacts?.engineSlice).toBeNull();
  view1.unmount();

  // Case 2: Rust-engine mode (legacy tree unready, legacy ContactsStore unready) ->
  // Rust contacts render but fail closed read-only (`canWrite: false`).
  containerSnapshot = { nodes: [], ready: false };
  const view2 = render(
    <AppHostConfigProvider value={hostConfig}>
      <AppCapabilitiesProvider>
        <LocalKeyringLockProvider>
          <LogProvider>
            <TearleadsProvider>
              <EngineProvider>
                <ContactsProvider>
                  <Probe />
                </ContactsProvider>
              </EngineProvider>
            </TearleadsProvider>
          </LogProvider>
        </LocalKeyringLockProvider>
      </AppCapabilitiesProvider>
    </AppHostConfigProvider>,
  );
  await act(async () => {
    await captured.host?.open({
      dbName: "contacts-rust-readonly-test",
      key: "k",
      persistence: "memory",
      scopeKey: "alice",
    });
  });
  await waitFor(() => {
    expect(captured.contacts?.engineSlice?.status).toBe("ready");
    expect(captured.contacts?.entries.map((e) => e.firstName)).toEqual([
      "ReadOnly",
    ]);
  });
  expect(captured.contacts?.canWrite).toBe(false);
  expect(captured.contacts?.entries[0]?.canWrite).toBe(false);
  view2.unmount();
});
