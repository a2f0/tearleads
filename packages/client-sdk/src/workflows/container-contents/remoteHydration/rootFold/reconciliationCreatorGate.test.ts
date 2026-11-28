import { expect, test } from "bun:test";
import { createDomainScope } from "../../../../data/shared/domainScope";
import type { ExecSql } from "../../../../data/sqlite/sqlSchema";
import type { ContainerContentsPersistence } from "../../containerPersistence";
import { createContainerMetadataDocument } from "../../metadata/containerMetadataDocument";
import { rememberDestinationRole } from "../destination/destinationRoleCache";
import { reconcileLocalOnlySystemContainers } from "../reconciliation";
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

test("pre-login local system container refuses to fold into another user's system container and reports signer_mismatch", async () => {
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
    parentId: "remote-root",
    remote: true,
    systemSlot: SYSTEM_SLOT,
  });
  rememberDestinationRole(execSql, remoteSystem.container, {
    createSignerUserId: "attacker-user",
    metadataDocumentId: "remote-contacts-metadata",
    parentId: "remote-root",
    rootContainerId: "remote-root",
    rootCreateManifestHash: "attacker-root-genesis",
    rootCreateSignerUserId: "attacker-user",
    rootMetadataDocumentId: "attacker-root-metadata",
    systemSlot: SYSTEM_SLOT,
  });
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
        rootContainerId: "remote-root",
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

  const reconciled = await reconcileLocalOnlySystemContainers({
    remoteSystemState: remoteSystem,
    state,
  });

  expect(reconciled).toBe(0);
  expect(systemReconciliations).toHaveLength(0);
  expect(state.containersById.has(localSystem.container.id)).toBe(true);
  expect(incidents).toEqual([
    {
      error: expect.objectContaining({ code: "signer_mismatch" }),
      operation: "container.system.reconcile",
    },
  ]);
});

test("pre-login local system container waits when the remote system container role is not cached", async () => {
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
    parentId: "remote-root",
    remote: true,
    systemSlot: SYSTEM_SLOT,
  });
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
        rootContainerId: "remote-root",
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

  const reconciled = await reconcileLocalOnlySystemContainers({
    remoteSystemState: remoteSystem,
    state,
  });

  expect(reconciled).toBe(0);
  expect(systemReconciliations).toHaveLength(0);
  expect(state.containersById.has(localSystem.container.id)).toBe(true);
  expect(incidents).toEqual([]);
});

test("pre-login local system container refuses to fold when auth.rootContainerId is absent", async () => {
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
    parentId: "remote-root",
    remote: true,
    systemSlot: SYSTEM_SLOT,
  });
  rememberDestinationRole(execSql, remoteSystem.container, {
    createSignerUserId: "user-1",
    metadataDocumentId: "remote-contacts-metadata",
    parentId: "remote-root",
    rootContainerId: "remote-root",
    rootCreateManifestHash: "root-genesis",
    rootCreateSignerUserId: "user-1",
    rootMetadataDocumentId: "root-metadata",
    systemSlot: SYSTEM_SLOT,
  });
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
        reportSecurityIncident: async (
          error: unknown,
          context: { operation: string },
        ) => {
          incidents.push({ error, operation: context.operation });
        },
      },
    },
  } as unknown as RemoteContainerHydrationState;

  const reconciled = await reconcileLocalOnlySystemContainers({
    remoteSystemState: remoteSystem,
    state,
  });

  expect(reconciled).toBe(0);
  expect(systemReconciliations).toHaveLength(0);
  expect(state.containersById.has(localSystem.container.id)).toBe(true);
  expect(incidents).toEqual([]);
});
