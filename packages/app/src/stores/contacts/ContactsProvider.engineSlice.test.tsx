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
import { createAppHostConfig } from "../../host/AppHostConfig";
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
  let pushHandlers: EngineTransportPushHandlers | null = null;

  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (
        command.method === "getSliceSnapshot" &&
        command.slice === "contacts"
      ) {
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
    engineSlice: null,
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
  } = {
    contacts: null,
    host: null,
  };

  function Probe() {
    captured.host = useOptionalEngineHost();
    captured.contacts = useContacts();
    return null;
  }

  const hostConfig = createAppHostConfig({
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
  expect(captured.contacts?.entries[0]).toMatchObject({
    birthday: "1990-05-10",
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
