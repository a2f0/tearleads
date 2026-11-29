import { expect, test } from "bun:test";
import { createNativeTestExecSql } from "@tearleads/test-utils";
import { createDomainScope } from "../../../../data/shared/domainScope";
import type { ExecSql } from "../../../../data/sqlite/sqlSchema";
import type { ContainerContentsPersistence } from "../../containerPersistence";
import { createContainerMetadataDocument } from "../../metadata/containerMetadataDocument";
import {
  type DestinationRole,
  hydrateOfflineSessionRoles,
  persistVerifiedSessionRole,
  rememberDestinationRole,
} from "../destination/destinationRoleCache";
import {
  reconcileLocalOnlyRootContainers,
  reconcileLocalOnlySystemContainers,
} from "../reconciliation";
import type { ContainerState, RemoteContainerHydrationState } from "../types";

const ORGANIZATION_ID = "remote-organization";
const SYSTEM_SLOT = "sys_v1_recovered_contacts";

async function makeContainer(input: {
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

async function createSystemGateFixture(options?: {
  readonly remoteParentId?: string | undefined;
  readonly role?: DestinationRole | null | undefined;
  readonly rootContainerId?: string | null | undefined;
}) {
  const systemReconciliations: Array<
    Parameters<ContainerContentsPersistence["reconcileLocalSystemContainer"]>[1]
  > = [];
  const incidents: Array<{ error: unknown; operation: string }> = [];
  const execSql = (() => Promise.resolve([])) as ExecSql;
  const localRoot = await makeContainer({
    id: "local-root",
    organizationId: "",
    parentId: null,
    remote: false,
  });
  const localSystem = await makeContainer({
    id: "local-contacts",
    organizationId: "",
    parentId: localRoot.container.id,
    remote: false,
    systemSlot: SYSTEM_SLOT,
  });
  const remoteSystem = await makeContainer({
    id: "remote-contacts",
    organizationId: ORGANIZATION_ID,
    parentId: options?.remoteParentId ?? "remote-root",
    remote: true,
    systemSlot: SYSTEM_SLOT,
  });
  if (options?.role) {
    rememberDestinationRole(execSql, remoteSystem.container, options.role);
  }
  const state = {
    containersById: new Map<string, ContainerState>([
      [localRoot.container.id, localRoot],
      [localSystem.container.id, localSystem],
      [remoteSystem.container.id, remoteSystem],
    ]),
    persistence: {
      reconcileLocalSystemContainer: async (
        _execSql: ExecSql,
        input: (typeof systemReconciliations)[number],
      ) => {
        systemReconciliations.push(input);
      },
    } as unknown as ContainerContentsPersistence,
    runtime: {
      auth: {
        defaultOrganizationId: "personal-organization",
        isAuthenticated: true,
        organizationId: ORGANIZATION_ID,
        rootContainerId:
          options && "rootContainerId" in options
            ? options.rootContainerId
            : "remote-root",
        userId: "user-1",
      },
      infra: { execSql },
      state: {
        containerId: "local-root",
        domainScope: createDomainScope(),
      },
      util: {
        log: () => undefined,
        reportSecurityIncident: async (
          error: unknown,
          context: { operation: string },
        ) => {
          incidents.push({ error, operation: context.operation });
        },
      },
    },
  } as unknown as RemoteContainerHydrationState;
  return { incidents, localSystem, remoteSystem, state, systemReconciliations };
}

test("pre-login local system container refuses attacker target and reports signer_mismatch once", async () => {
  const fixture = await createSystemGateFixture({
    role: {
      createSignerUserId: "attacker-user",
      metadataDocumentId: "remote-contacts-metadata",
      parentId: "remote-root",
      rootContainerId: "remote-root",
      rootCreateManifestHash: "attacker-root-genesis",
      rootCreateSignerUserId: "attacker-user",
      rootMetadataDocumentId: "attacker-root-metadata",
      systemSlot: SYSTEM_SLOT,
    },
  });

  for (let pass = 0; pass < 2; pass++) {
    const reconciled = await reconcileLocalOnlySystemContainers({
      remoteSystemState: fixture.remoteSystem,
      state: fixture.state,
    });
    expect(reconciled).toBe(0);
  }

  expect(fixture.systemReconciliations).toHaveLength(0);
  expect(
    fixture.state.containersById.has(fixture.localSystem.container.id),
  ).toBe(true);
  expect(fixture.incidents).toEqual([
    {
      error: expect.objectContaining({ code: "signer_mismatch" }),
      operation: "container.system.reconcile",
    },
  ]);
});

test("pre-login local system container waits when the remote system container role is not cached", async () => {
  const fixture = await createSystemGateFixture({ role: null });

  const reconciled = await reconcileLocalOnlySystemContainers({
    remoteSystemState: fixture.remoteSystem,
    state: fixture.state,
  });

  expect(reconciled).toBe(0);
  expect(fixture.systemReconciliations).toHaveLength(0);
  expect(
    fixture.state.containersById.has(fixture.localSystem.container.id),
  ).toBe(true);
  expect(fixture.incidents).toEqual([]);
});

test("pre-login local system container skips a different root or missing auth.rootContainerId without incident", async () => {
  const missingRoot = await createSystemGateFixture({
    role: {
      createSignerUserId: "user-1",
      metadataDocumentId: "remote-contacts-metadata",
      parentId: "remote-root",
      rootContainerId: "remote-root",
      rootCreateManifestHash: "root-genesis",
      rootCreateSignerUserId: "user-1",
      rootMetadataDocumentId: "root-metadata",
      systemSlot: SYSTEM_SLOT,
    },
    rootContainerId: null,
  });
  expect(
    await reconcileLocalOnlySystemContainers({
      remoteSystemState: missingRoot.remoteSystem,
      state: missingRoot.state,
    }),
  ).toBe(0);
  expect(missingRoot.incidents).toEqual([]);

  const otherRoot = await createSystemGateFixture({
    remoteParentId: "other-root",
    role: {
      createSignerUserId: "user-1",
      metadataDocumentId: "remote-contacts-metadata",
      parentId: "other-root",
      rootContainerId: "other-root",
      rootCreateManifestHash: "other-root-genesis",
      rootCreateSignerUserId: "user-1",
      rootMetadataDocumentId: "other-root-metadata",
      systemSlot: SYSTEM_SLOT,
    },
    rootContainerId: "remote-root",
  });
  expect(
    await reconcileLocalOnlySystemContainers({
      remoteSystemState: otherRoot.remoteSystem,
      state: otherRoot.state,
    }),
  ).toBe(0);
  expect(otherRoot.incidents).toEqual([]);
});

test("cold start with durable verified_session_roots folds re-homed system twin after root merge without live child verification", async () => {
  const { close, execSql } = createNativeTestExecSql();
  try {
    const remoteRoot = await makeContainer({
      id: "remote-root",
      organizationId: ORGANIZATION_ID,
      parentId: null,
      remote: true,
    });
    const remoteSystem = await makeContainer({
      id: "remote-contacts",
      organizationId: ORGANIZATION_ID,
      parentId: "remote-root",
      remote: true,
      systemSlot: SYSTEM_SLOT,
    });
    const localRoot = await makeContainer({
      id: "local-root",
      organizationId: "",
      parentId: null,
      remote: false,
    });
    const localSystem = await makeContainer({
      id: "local-contacts",
      organizationId: "",
      parentId: "local-root",
      remote: false,
      systemSlot: SYSTEM_SLOT,
    });

    // Persist durable verified role for remote-contacts, then simulate cold start
    // on a fresh ExecSql wrapper so live rolesByDatabase starts empty.
    await persistVerifiedSessionRole(execSql, remoteSystem.container, {
      createSignerUserId: "user-1",
      metadataDocumentId: "remote-contacts-metadata",
      parentId: "remote-root",
      rootContainerId: "remote-root",
      rootCreateManifestHash: "root-genesis",
      rootCreateSignerUserId: "user-1",
      rootMetadataDocumentId: "remote-root-metadata",
      systemSlot: SYSTEM_SLOT,
    });
    const coldExecSql = ((
      sql: string,
      bind?: Parameters<ExecSql>[1],
      options?: { rowMode?: "object" | "array" },
    ) => execSql(sql, bind, options)) as ExecSql;
    await hydrateOfflineSessionRoles(coldExecSql);

    // Only the root gets live-verified during startup root hydration; remote-contacts
    // still has NO live in-memory role, only its durable verified_session_roots row.
    rememberDestinationRole(coldExecSql, remoteRoot.container, {
      createSignerUserId: "user-1",
      metadataDocumentId: "remote-root-metadata",
      parentId: null,
      rootContainerId: "remote-root",
      rootCreateManifestHash: "root-genesis",
      rootCreateSignerUserId: "user-1",
      rootMetadataDocumentId: "remote-root-metadata",
      systemSlot: null,
    });

    const rootReconciliations: unknown[] = [];
    const systemReconciliations: unknown[] = [];
    const state = {
      containersById: new Map<string, ContainerState>([
        [localRoot.container.id, localRoot],
        [localSystem.container.id, localSystem],
        [remoteRoot.container.id, remoteRoot],
        [remoteSystem.container.id, remoteSystem],
      ]),
      persistence: {
        reconcileLocalRootContainer: async (
          _execSql: ExecSql,
          input: unknown,
        ) => {
          rootReconciliations.push(input);
        },
        reconcileLocalSystemContainer: async (
          _execSql: ExecSql,
          input: unknown,
        ) => {
          systemReconciliations.push(input);
        },
      } as unknown as ContainerContentsPersistence,
      runtime: {
        adoptRootContainer: () => true,
        auth: {
          defaultOrganizationId: ORGANIZATION_ID,
          isAuthenticated: true,
          organizationId: ORGANIZATION_ID,
          rootContainerId: "remote-root",
          userId: "user-1",
        },
        infra: { execSql: coldExecSql },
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

    // Root merge reparents local-contacts under remote-root (giving it organizationId),
    // and post-merge system fold completes using the durable verified_session_roots row.
    const mergedRoots = await reconcileLocalOnlyRootContainers({
      remoteRootState: remoteRoot,
      state,
    });
    expect(mergedRoots).toBe(1);
    expect(rootReconciliations).toHaveLength(1);
    expect(systemReconciliations).toHaveLength(1);
    expect(state.containersById.has("local-contacts")).toBe(false);
    expect(state.containersById.has("remote-contacts")).toBe(true);
  } finally {
    close();
  }
});

test("same-org metadata root (parentId null) still folds when auth.rootContainerId is null", async () => {
  const execSql = (() => Promise.resolve([])) as ExecSql;
  const metadataSlot = `sys_v1_${"m".repeat(43)}`;
  const localMeta = await makeContainer({
    id: "local-org-metadata",
    organizationId: ORGANIZATION_ID,
    parentId: null,
    remote: false,
    systemSlot: metadataSlot,
  });
  const remoteMeta = await makeContainer({
    id: "remote-org-metadata",
    organizationId: ORGANIZATION_ID,
    parentId: null,
    remote: true,
    systemSlot: metadataSlot,
  });
  const systemReconciliations: unknown[] = [];
  const state = {
    containersById: new Map<string, ContainerState>([
      [localMeta.container.id, localMeta],
      [remoteMeta.container.id, remoteMeta],
    ]),
    persistence: {
      reconcileLocalSystemContainer: async (
        _execSql: ExecSql,
        input: unknown,
      ) => {
        systemReconciliations.push(input);
      },
    } as unknown as ContainerContentsPersistence,
    runtime: {
      auth: {
        defaultOrganizationId: "personal-organization",
        isAuthenticated: true,
        organizationId: ORGANIZATION_ID,
        rootContainerId: null,
        userId: "user-1",
      },
      infra: { execSql },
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

  const folded = await reconcileLocalOnlySystemContainers({
    remoteSystemState: remoteMeta,
    state,
  });
  expect(folded).toBe(1);
  expect(systemReconciliations).toHaveLength(1);
  expect(state.containersById.has(localMeta.container.id)).toBe(false);
});
