import { expect, test } from "bun:test";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
  Tearleads,
} from "@tearleads/client-sdk";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { RuntimeSnapshot } from "../sdk/TearleadsProvider";
import {
  createSystemBootstrapTargetKey,
  runSystemBootstrap,
} from "./systemBootstrapRun";
import { ensureSystemBootstrapContainer } from "./systemContainerBootstrap";

const CONTACTS_SLOT =
  "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const;
const TRASH_SLOT =
  "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as const;

const contactsSystemContainer: UserSystemContainer = {
  icon: null,
  kind: "contacts",
  name: "Contacts",
  provisionedAtOrganizationCreation: false,
  systemSlot: CONTACTS_SLOT,
};

const trashSystemContainer: UserSystemContainer = {
  icon: "theme:trash",
  kind: "trash",
  name: "Trash",
  provisionedAtOrganizationCreation: true,
  systemSlot: TRASH_SLOT,
};

function appData(): RuntimeSnapshot {
  return {
    auth: {
      isAuthenticated: true,
      organizationId: "organization-id",
      userId: "user-id",
    },
    crypto: {
      signingFingerprint: "signing-fingerprint",
    },
    infra: {
      dbId: "db-id",
    },
    state: {
      containerId: "root-container-id",
      documentContainerId: "root-container-id",
    },
  } as RuntimeSnapshot;
}

function contactContainerNode(
  status: ContainerNode["syncState"]["status"],
): ContainerNode {
  return {
    id: "contacts-container-id",
    kind: "container",
    name: "Contacts",
    organizationId: "organization-id",
    parentId: "root-container-id",
    syncState: {
      category: null,
      lastError: null,
      pendingAttachmentBytes: 0,
      pendingAttachmentCount: 0,
      pendingUpdateCount: status === "pending" ? 1 : 0,
      refusalCode: null,
      status,
    },
    systemSlot: CONTACTS_SLOT,
  };
}

function storeWithEnsureCounter(input: {
  readonly calls: string[];
}): ContainerContentsStore {
  return {
    ensureSystemContainer: async (systemSlot: ContainerSystemSlot) => {
      input.calls.push(systemSlot);
      return null;
    },
    getSnapshot: () => ({
      nodes: [],
      ready: true,
    }),
    // The signed-in run lists the account, which holds no Contacts.
    refreshRootLane: async () => true,
  } as unknown as ContainerContentsStore;
}

test("system bootstrap skips Contacts when contact bootstrap is disabled", async () => {
  const calls: string[] = [];

  await expect(
    runSystemBootstrap({
      appData: appData(),
      bootstrapContacts: false,
      containerContentsStore: storeWithEnsureCounter({ calls }),
      systemContainers: [contactsSystemContainer, trashSystemContainer],
      targetKey: "target",
      tearleads: {} as Tearleads,
    }),
  ).resolves.toBe("complete");
  expect(calls).toEqual([]);
});

test("system bootstrap still attempts Contacts when contact bootstrap is enabled", async () => {
  const calls: string[] = [];

  await expect(
    runSystemBootstrap({
      appData: appData(),
      bootstrapContacts: true,
      containerContentsStore: storeWithEnsureCounter({ calls }),
      systemContainers: [contactsSystemContainer, trashSystemContainer],
      targetKey: "target",
      tearleads: {} as Tearleads,
    }),
  ).resolves.toBe("incomplete");
  expect(calls).toEqual([CONTACTS_SLOT]);
});

test("a signed-in run the account could not answer says so, and makes no Contacts", async () => {
  const failure = new Error("listing refused");
  for (const [refreshRootLane, expectedLog] of [
    // The listing did not complete.
    [async () => false, []],
    // The listing was refused outright: asked again, not a failed run.
    [() => Promise.reject(failure), [failure]],
  ] as const) {
    const calls: string[] = [];
    const logged: unknown[] = [];
    const store = {
      ...storeWithEnsureCounter({ calls }),
      refreshRootLane,
    } as unknown as ContainerContentsStore;

    await expect(
      runSystemBootstrap({
        appData: appData(),
        bootstrapContacts: true,
        containerContentsStore: store,
        systemContainers: [contactsSystemContainer, trashSystemContainer],
        targetKey: "target",
        tearleads: {
          logError: (_message: string, cause: unknown) => logged.push(cause),
        } as unknown as Tearleads,
      }),
    ).resolves.toBe("account-unknown");
    expect(calls).toEqual([]);
    expect(logged).toEqual([...expectedLog]);
  }
});

test("system bootstrap creates no Contacts when the session changed during the account listing", async () => {
  const current = {
    containerId: "root-container-id",
    organizationId: "organization-id",
    userId: "user-id",
  };
  for (const session of [
    { ...current, userId: null },
    { ...current, organizationId: "another-organization" },
    // The listing is read against the root's children.
    { ...current, containerId: "adopted-root-id" },
  ]) {
    const calls: string[] = [];

    await expect(
      runSystemBootstrap({
        appData: appData(),
        bootstrapContacts: true,
        containerContentsStore: storeWithEnsureCounter({ calls }),
        systemContainers: [contactsSystemContainer],
        targetKey: "target",
        tearleads: { session } as Tearleads,
      }),
    ).resolves.toBe("account-unknown");
    expect(calls).toEqual([]);
  }
});

test("system bootstrap target does not re-key while Contacts create is pending", () => {
  const localOnlyKey = createSystemBootstrapTargetKey({
    appData: appData(),
    bootstrapContacts: true,
    contactsContainer: contactContainerNode("local-only"),
    systemContainers: [contactsSystemContainer],
  });
  const pendingKey = createSystemBootstrapTargetKey({
    appData: appData(),
    bootstrapContacts: true,
    contactsContainer: contactContainerNode("pending"),
    systemContainers: [contactsSystemContainer],
  });
  const syncedKey = createSystemBootstrapTargetKey({
    appData: appData(),
    bootstrapContacts: true,
    contactsContainer: contactContainerNode("synced"),
    systemContainers: [contactsSystemContainer],
  });

  expect(pendingKey).toBe(localOnlyKey);
  expect(syncedKey).not.toBe(localOnlyKey);
});

test("system bootstrap target waits for auth before remote self-contact bootstrap", () => {
  const unauthenticatedAppData = {
    ...appData(),
    auth: {
      isAuthenticated: false,
      organizationId: null,
      userId: null,
    },
  } as RuntimeSnapshot;

  const localOnlyKey = createSystemBootstrapTargetKey({
    appData: unauthenticatedAppData,
    bootstrapContacts: true,
    contactsContainer: contactContainerNode("local-only"),
    systemContainers: [contactsSystemContainer],
  });
  const syncedKey = createSystemBootstrapTargetKey({
    appData: unauthenticatedAppData,
    bootstrapContacts: true,
    contactsContainer: contactContainerNode("synced"),
    systemContainers: [contactsSystemContainer],
  });

  expect(syncedKey).toBe(localOnlyKey);
});

test("system bootstrap does not promote an existing local-only system container", async () => {
  const existing = contactContainerNode("local-only");
  const calls: string[] = [];
  const store = {
    ensureSystemContainer: async (systemSlot: ContainerSystemSlot) => {
      calls.push(systemSlot);
      return existing;
    },
    getSnapshot: () => ({
      nodes: [existing],
      ready: true,
    }),
  } as unknown as ContainerContentsStore;

  await expect(
    ensureSystemBootstrapContainer({
      currentOrganizationId: "organization-id",
      currentRootContainerId: "root-container-id",
      isAuthenticated: true,
      store,
      systemContainer: contactsSystemContainer,
    }),
  ).resolves.toBe(existing);
  expect(calls).toEqual([]);
});
