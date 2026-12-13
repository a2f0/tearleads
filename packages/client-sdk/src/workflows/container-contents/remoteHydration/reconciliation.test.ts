import { expect, test } from "bun:test";
import { createDomainScope } from "../../../data/shared/domainScope";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import type { ContainerContentsPersistence } from "../containerPersistence";
import { createContainerMetadataDocument } from "../metadata/containerMetadataDocument";
import type { ContainerContentsRootAdoptionInput } from "../runtime";
import { rememberDestinationRole } from "./destination/destinationRoleCache";
import {
  reconcileLocalOnlyRootContainers,
  reconcileLocalOnlySystemContainers,
} from "./reconciliation";
import type { ContainerState, RemoteContainerHydrationState } from "./types";

const ORGANIZATION_ID = "remote-organization";
const SYSTEM_SLOT = "sys_v1_recovered_contacts";

async function containerState(input: {
  id: string;
  organizationId: string;
  parentId: string | null;
  remote: boolean;
  systemSlot?: string | null | undefined;
}): Promise<ContainerState> {
  const doc = await createContainerMetadataDocument(input.id);
  const metadataDocumentId = input.remote ? `${input.id}-metadata` : null;
  return {
    container: {
      effectiveAccessLevel: "admin",
      icon: null,
      id: input.id,
      metadataDocumentId,
      name: input.parentId === null ? "/" : "Contacts",
      organizationId: input.organizationId,
      parentId: input.parentId,
      systemSlot: input.systemSlot ?? null,
    },
    doc,
    record: {
      accessEpoch: 1,
      accessStateHash: input.remote ? `${input.id}-access-state` : null,
      contentKeyBundle: null,
      documentId: metadataDocumentId,
      documentKekTargets: null,
      documentManifestBundle: null,
      id: input.id,
      lastCommitLsn: null,
      metadataUpdates: "",
      snapshotEndVersion: "",
    },
  };
}

async function reconciliationFixture() {
  const rootReconciliations: Array<
    Parameters<ContainerContentsPersistence["reconcileLocalRootContainer"]>[1]
  > = [];
  const systemReconciliations: Array<
    Parameters<ContainerContentsPersistence["reconcileLocalSystemContainer"]>[1]
  > = [];
  const rootAdoptions: ContainerContentsRootAdoptionInput[] = [];
  const persistence = {
    reconcileLocalRootContainer: async (
      _execSql: ExecSql,
      input: (typeof rootReconciliations)[number],
    ) => {
      rootReconciliations.push(input);
    },
    reconcileLocalSystemContainer: async (
      _execSql: ExecSql,
      input: (typeof systemReconciliations)[number],
    ) => {
      systemReconciliations.push(input);
    },
  } as unknown as ContainerContentsPersistence;
  const state = {
    containersById: new Map<string, ContainerState>(),
    persistence,
    runtime: {
      adoptRootContainer: (input: ContainerContentsRootAdoptionInput) => {
        rootAdoptions.push(input);
        return true;
      },
      auth: {
        defaultOrganizationId: "personal-organization",
        rootContainerId: "remote-root",
        isAuthenticated: true,
        organizationId: ORGANIZATION_ID,
        userId: "user-1",
      },
      infra: { execSql: (() => Promise.resolve([])) as ExecSql },
      state: {
        containerId: "local-root",
        domainScope: createDomainScope(),
      },
      util: {
        log: () => undefined,
        reportSecurityIncident: async () => undefined,
      },
    },
  } as unknown as RemoteContainerHydrationState;

  const localRoot = await containerState({
    id: "local-root",
    organizationId: "",
    parentId: null,
    remote: false,
  });
  const localSystem = await containerState({
    id: "local-contacts",
    organizationId: "",
    parentId: localRoot.container.id,
    remote: false,
    systemSlot: SYSTEM_SLOT,
  });
  const remoteRoot = await containerState({
    id: "remote-root",
    organizationId: ORGANIZATION_ID,
    parentId: null,
    remote: true,
  });
  const seedOwnRole = (container: ContainerState["container"]) =>
    rememberDestinationRole(state.runtime.infra.execSql, container, {
      createSignerUserId: "user-1",
      metadataDocumentId: `${container.id}-metadata`,
      parentId: container.parentId,
      rootContainerId: "remote-root",
      rootCreateManifestHash: "fixture-root-genesis",
      rootCreateSignerUserId: "user-1",
      rootMetadataDocumentId: "fixture-root-metadata",
      systemSlot: container.systemSlot,
    });
  seedOwnRole(remoteRoot.container);
  const remoteSystem = await containerState({
    id: "remote-contacts",
    organizationId: ORGANIZATION_ID,
    parentId: remoteRoot.container.id,
    remote: true,
    systemSlot: SYSTEM_SLOT,
  });
  seedOwnRole(remoteSystem.container);
  for (const container of [localRoot, localSystem, remoteRoot]) {
    state.containersById.set(container.container.id, container);
  }

  return {
    localRoot,
    localSystem,
    remoteRoot,
    remoteSystem,
    rootAdoptions,
    rootReconciliations,
    state,
    systemReconciliations,
  };
}

test("local system reconciliation converges regardless of remote page ordering", async () => {
  for (const remoteSystemFirst of [true, false]) {
    const fixture = await reconciliationFixture();
    let documentPrimingRequests = 0;
    if (remoteSystemFirst) {
      fixture.state.containersById.set(
        fixture.remoteSystem.container.id,
        fixture.remoteSystem,
      );
    }

    await reconcileLocalOnlyRootContainers({
      remoteRootState: fixture.remoteRoot,
      requestDocumentPriming: () => {
        documentPrimingRequests += 1;
      },
      state: fixture.state,
    });

    if (!remoteSystemFirst) {
      fixture.state.containersById.set(
        fixture.remoteSystem.container.id,
        fixture.remoteSystem,
      );
      await reconcileLocalOnlySystemContainers({
        requestDocumentPriming: () => {
          documentPrimingRequests += 1;
        },
        remoteSystemState: fixture.remoteSystem,
        state: fixture.state,
      });
    }

    expect(
      fixture.state.containersById.has(fixture.localRoot.container.id),
    ).toBe(false);
    expect(
      fixture.state.containersById.has(fixture.localSystem.container.id),
    ).toBe(false);
    expect(Array.from(fixture.state.containersById.keys()).sort()).toEqual([
      "remote-contacts",
      "remote-root",
    ]);
    expect(fixture.rootReconciliations).toHaveLength(1);
    expect(documentPrimingRequests).toBe(remoteSystemFirst ? 1 : 2);
    expect(fixture.systemReconciliations).toHaveLength(1);
    expect(fixture.rootReconciliations[0]).toMatchObject({
      descendantReparents: [
        {
          awaitParentListing: true,
          containerId: "local-contacts",
          parentContainerId: "remote-root",
          updateCreateIntent: true,
        },
      ],
      localRootContainerId: "local-root",
      remoteRootContainerId: "remote-root",
    });
    expect(fixture.systemReconciliations[0]).toMatchObject({
      localContainerId: "local-contacts",
      remoteContainerId: "remote-contacts",
      remoteOrganizationId: ORGANIZATION_ID,
    });
  }
});

test("a root fold holds only a re-homed system create for its new parent's listing", async () => {
  const fixture = await reconciliationFixture();
  const folder = await containerState({
    id: "local-folder",
    organizationId: "",
    parentId: fixture.localRoot.container.id,
    remote: false,
  });
  const nestedSystem = await containerState({
    id: "local-nested-system",
    organizationId: "",
    parentId: folder.container.id,
    remote: false,
    systemSlot: "sys_v1_nested",
  });
  for (const container of [folder, nestedSystem]) {
    fixture.state.containersById.set(container.container.id, container);
  }

  await reconcileLocalOnlyRootContainers({
    remoteRootState: fixture.remoteRoot,
    state: fixture.state,
  });

  const holds = Object.fromEntries(
    (fixture.rootReconciliations[0]?.descendantReparents ?? []).map(
      (reparent) => [reparent.containerId, reparent.awaitParentListing],
    ),
  );
  expect(holds).toEqual({
    "local-contacts": true,
    "local-folder": false,
    "local-nested-system": false,
  });
});

test("a root fold re-homes a child the hydration pass's index missed", async () => {
  // The boot's own Contacts can be created while a hydration pass runs, after
  // the pass indexed the tree. The fold must still move it off the local root.
  const fixture = await reconciliationFixture();

  await reconcileLocalOnlyRootContainers({
    childIdsByParentId: new Map(),
    remoteRootState: fixture.remoteRoot,
    state: fixture.state,
  });

  expect(fixture.rootReconciliations[0]?.descendantReparents).toEqual([
    {
      awaitParentListing: true,
      containerId: "local-contacts",
      parentContainerId: "remote-root",
      updateCreateIntent: true,
    },
  ]);
  expect(fixture.localSystem.container.parentId).toBe("remote-root");
});

test("a system fold re-homes a child the hydration pass's index missed", async () => {
  const fixture = await reconciliationFixture();
  await reconcileLocalOnlyRootContainers({
    remoteRootState: fixture.remoteRoot,
    state: fixture.state,
  });
  const child = await containerState({
    id: "local-contacts-child",
    organizationId: ORGANIZATION_ID,
    parentId: fixture.localSystem.container.id,
    remote: false,
  });
  fixture.state.containersById.set(child.container.id, child);
  fixture.state.containersById.set(
    fixture.remoteSystem.container.id,
    fixture.remoteSystem,
  );

  await reconcileLocalOnlySystemContainers({
    childIdsByParentId: new Map(),
    remoteSystemState: fixture.remoteSystem,
    state: fixture.state,
  });

  expect(fixture.systemReconciliations).toHaveLength(1);
  expect(child.container.parentId).toBe("remote-contacts");
});

test("root reconciliation requests priming after known system twins converge", async () => {
  const fixture = await reconciliationFixture();
  fixture.state.containersById.set(
    fixture.remoteSystem.container.id,
    fixture.remoteSystem,
  );
  const events: string[] = [];
  fixture.state.persistence.reconcileLocalSystemContainer = async () => {
    events.push("system-reconciled");
  };

  await reconcileLocalOnlyRootContainers({
    remoteRootState: fixture.remoteRoot,
    requestDocumentPriming: () => {
      events.push("priming-requested");
    },
    state: fixture.state,
  });

  expect(events).toEqual(["system-reconciled", "priming-requested"]);
});

test("root reconciliation adopts the exact active secondary-org root", async () => {
  const fixture = await reconciliationFixture();

  await reconcileLocalOnlyRootContainers({
    remoteRootState: fixture.remoteRoot,
    state: fixture.state,
  });

  expect(fixture.rootAdoptions).toEqual([
    {
      domainScope: fixture.state.runtime.state.domainScope,
      expectedContainerId: "local-root",
      nextContainerId: "remote-root",
      organizationId: ORGANIZATION_ID,
      userId: "user-1",
    },
  ]);
});

test("system-only reconciliation requests document priming", async () => {
  const fixture = await reconciliationFixture();
  fixture.state.containersById.delete(fixture.localRoot.container.id);
  fixture.localSystem.container = {
    ...fixture.localSystem.container,
    parentId: "deleted-local-root",
  };
  let documentPrimingRequests = 0;

  await reconcileLocalOnlySystemContainers({
    requestDocumentPriming: () => {
      documentPrimingRequests += 1;
    },
    remoteSystemState: fixture.remoteSystem,
    state: fixture.state,
  });

  expect(fixture.systemReconciliations).toHaveLength(1);
  expect(documentPrimingRequests).toBe(1);
});

// "account-root": a first launch that registered keeps its root, so its
// pre-auth copy already sits under the account's root, beside the twin.
test("home system reconciliation folds pre-auth candidates whatever their parent", async () => {
  for (const parentState of [
    "missing",
    "local-root",
    "account-root",
  ] as const) {
    const fixture = await reconciliationFixture();
    fixture.state.containersById.clear();
    const parents = {
      "account-root": fixture.remoteRoot,
      "local-root": fixture.localRoot,
      missing: null,
    };
    const parent = parents[parentState];
    const staleParentId = parent?.container.id ?? "deleted-local-root";
    fixture.localSystem.container = {
      ...fixture.localSystem.container,
      parentId: staleParentId,
    };
    if (parent) fixture.state.containersById.set(parent.container.id, parent);
    fixture.state.containersById.set(
      fixture.localSystem.container.id,
      fixture.localSystem,
    );
    fixture.state.containersById.set(
      fixture.remoteSystem.container.id,
      fixture.remoteSystem,
    );

    await reconcileLocalOnlySystemContainers({
      remoteSystemState: fixture.remoteSystem,
      state: fixture.state,
    });

    expect(
      fixture.state.containersById.has(fixture.localSystem.container.id),
    ).toBe(false);
    expect(fixture.systemReconciliations).toHaveLength(1);
    expect(fixture.systemReconciliations[0]).toMatchObject({
      localContainerId: fixture.localSystem.container.id,
      remoteContainerId: fixture.remoteSystem.container.id,
      remoteOrganizationId: ORGANIZATION_ID,
    });
  }
});

test("orphan healing never adopts a foreign candidate or remote target", async () => {
  const foreignOrganizationId = "foreign-organization";
  for (const foreignSide of ["candidate", "target"] as const) {
    const fixture = await reconciliationFixture();
    let documentPrimingRequests = 0;
    fixture.state.containersById.clear();
    fixture.localSystem.container = {
      ...fixture.localSystem.container,
      organizationId: foreignSide === "candidate" ? foreignOrganizationId : "",
      parentId: "deleted-local-root",
    };
    fixture.remoteSystem.container = {
      ...fixture.remoteSystem.container,
      organizationId:
        foreignSide === "target" ? foreignOrganizationId : ORGANIZATION_ID,
    };
    fixture.state.containersById.set(
      fixture.localSystem.container.id,
      fixture.localSystem,
    );
    fixture.state.containersById.set(
      fixture.remoteSystem.container.id,
      fixture.remoteSystem,
    );

    await reconcileLocalOnlySystemContainers({
      requestDocumentPriming: () => {
        documentPrimingRequests += 1;
      },
      remoteSystemState: fixture.remoteSystem,
      state: fixture.state,
    });

    expect(
      fixture.state.containersById.has(fixture.localSystem.container.id),
    ).toBe(true);
    expect(fixture.systemReconciliations).toHaveLength(0);
    expect(documentPrimingRequests).toBe(0);
  }
});

test("a listed same-org root cannot replace the session's own root", async () => {
  const fixture = await reconciliationFixture();
  fixture.state.runtime = {
    ...fixture.state.runtime,
    auth: {
      ...fixture.state.runtime.auth,
      rootContainerId: "acknowledged-own-root",
    },
  };
  await reconcileLocalOnlyRootContainers({
    remoteRootState: fixture.remoteRoot,
    state: fixture.state,
  });
  expect(fixture.rootReconciliations).toHaveLength(0);
  expect(fixture.state.containersById.has(fixture.localRoot.container.id)).toBe(
    true,
  );
  expect(fixture.localSystem.container.parentId).toBe(
    fixture.localRoot.container.id,
  );
});

test("personal-root reconciliation preserves a metadata root awaiting content hydration", async () => {
  const fixture = await reconciliationFixture();
  const metadata = await containerState({
    id: "metadata-root",
    organizationId: ORGANIZATION_ID,
    parentId: null,
    remote: false,
    systemSlot: `sys_v1_${"a".repeat(43)}`,
  });
  fixture.state.containersById.set(metadata.container.id, metadata);
  await reconcileLocalOnlyRootContainers({
    remoteRootState: fixture.remoteRoot,
    state: fixture.state,
  });
  expect(fixture.rootReconciliations).toHaveLength(1);
  expect(fixture.state.containersById.get(metadata.container.id)).toBe(
    metadata,
  );
});
