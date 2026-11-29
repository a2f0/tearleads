import { expect, test } from "bun:test";
import { createDomainScope } from "../../../data/shared/domainScope";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { defaultContainerContentsPersistence } from "../../../workflows/container-contents/containerPersistence";
import type { ContainerState } from "../../../workflows/container-contents/remoteHydration";
import { rememberDestinationRole } from "../../../workflows/container-contents/remoteHydration/destination/destinationRoleCache";
import type { ContainerContentsStoreWorkflowRuntime } from "../../../workflows/container-contents/runtime";
import { recoverStoreStaleRoot } from "./documentRecovery";

function remoteRoot(id: string): ContainerState {
  return {
    container: {
      effectiveAccessLevel: "admin",
      id,
      metadataDocumentId: `${id}-metadata`,
      organizationId: "organization-1",
      parentId: null,
      systemSlot: null,
    },
    record: {
      accessStateHash: `${id}-access-state`,
      documentId: `${id}-metadata`,
    },
  } as unknown as ContainerState;
}

test("stale root recovery stops repeating signer_mismatch incidents for the same runtime", async () => {
  const incidents: unknown[] = [];
  const execSql = (() => Promise.resolve([])) as ExecSql;
  const root = remoteRoot("remote-root");
  rememberDestinationRole(execSql, root.container, {
    createSignerUserId: "attacker-user",
    metadataDocumentId: "remote-root-metadata",
    parentId: null,
    rootContainerId: "remote-root",
    rootCreateManifestHash: "attacker-root-genesis",
    rootCreateSignerUserId: "attacker-user",
    rootMetadataDocumentId: "remote-root-metadata",
    systemSlot: null,
  });
  const runtime = {
    adoptRootContainer: () => true,
    auth: {
      rootContainerId: "remote-root",
      defaultOrganizationId: "organization-1",
      isAuthenticated: true,
      organizationId: "organization-1",
      userId: "user-1",
    },
    infra: { execSql },
    state: {
      containerId: "stale-root",
      domainScope: createDomainScope(),
    },
    util: {
      log: () => {},
      reportSecurityIncident: async (error: unknown) => {
        incidents.push(error);
      },
    },
  } as unknown as ContainerContentsStoreWorkflowRuntime;
  const state = {
    containersById: new Map<string, ContainerState>([["remote-root", root]]),
    documentStoresNeedPriming: false,
    persistence: {
      ...defaultContainerContentsPersistence,
      containerExists: async () => false,
    },
    rootLaneHydrated: true,
    runtime,
  };

  await expect(recoverStoreStaleRoot(state)).resolves.toBe("unverified-target");
  await expect(recoverStoreStaleRoot(state)).resolves.toBe("not-needed");
  expect(incidents).toHaveLength(1);
});

test("stale root recovery retries verification-pending once the verified role is cached", async () => {
  const execSql = (() => Promise.resolve([])) as ExecSql;
  const root = remoteRoot("remote-root");
  let reassignments = 0;
  const state = {
    containersById: new Map<string, ContainerState>([["remote-root", root]]),
    documentStoresNeedPriming: false,
    persistence: {
      ...defaultContainerContentsPersistence,
      containerExists: async () => false,
      reassignContainerDocuments: async () => {
        reassignments += 1;
      },
    },
    rootLaneHydrated: true,
    runtime: {
      adoptRootContainer: () => true,
      auth: {
        rootContainerId: "remote-root",
        defaultOrganizationId: "organization-1",
        isAuthenticated: true,
        organizationId: "organization-1",
        userId: "user-1",
      },
      infra: { execSql },
      state: { containerId: "stale-root", domainScope: createDomainScope() },
      util: { log: () => {}, reportSecurityIncident: async () => undefined },
    } as unknown as ContainerContentsStoreWorkflowRuntime,
  };

  await expect(recoverStoreStaleRoot(state)).resolves.toBe(
    "verification-pending",
  );
  expect(reassignments).toBe(0);

  rememberDestinationRole(execSql, root.container, {
    createSignerUserId: "user-1",
    metadataDocumentId: "remote-root-metadata",
    parentId: null,
    rootContainerId: "remote-root",
    rootCreateManifestHash: "remote-root-genesis",
    rootCreateSignerUserId: "user-1",
    rootMetadataDocumentId: "remote-root-metadata",
    systemSlot: null,
  });
  await expect(recoverStoreStaleRoot(state)).resolves.toBe("reassigned");
  expect(reassignments).toBe(1);
});

test("stale root recovery caches unverified-target even when reportSecurityIncident throws", async () => {
  let reportAttempts = 0;
  const execSql = (() => Promise.resolve([])) as ExecSql;
  const root = remoteRoot("remote-root");
  rememberDestinationRole(execSql, root.container, {
    createSignerUserId: "attacker-user",
    metadataDocumentId: "remote-root-metadata",
    parentId: null,
    rootContainerId: "remote-root",
    rootCreateManifestHash: "attacker-root-genesis",
    rootCreateSignerUserId: "attacker-user",
    rootMetadataDocumentId: "remote-root-metadata",
    systemSlot: null,
  });
  const state = {
    containersById: new Map<string, ContainerState>([["remote-root", root]]),
    documentStoresNeedPriming: false,
    persistence: {
      ...defaultContainerContentsPersistence,
      containerExists: async () => false,
    },
    rootLaneHydrated: true,
    runtime: {
      adoptRootContainer: () => true,
      auth: {
        rootContainerId: "remote-root",
        defaultOrganizationId: "organization-1",
        isAuthenticated: true,
        organizationId: "organization-1",
        userId: "user-1",
      },
      infra: { execSql },
      state: { containerId: "stale-root", domainScope: createDomainScope() },
      util: {
        log: () => {},
        logError: () => {},
        reportSecurityIncident: async () => {
          reportAttempts += 1;
          throw new Error("incident transport down");
        },
      },
    } as unknown as ContainerContentsStoreWorkflowRuntime,
  };

  await expect(recoverStoreStaleRoot(state)).resolves.toBe("unverified-target");
  await expect(recoverStoreStaleRoot(state)).resolves.toBe("not-needed");
  expect(reportAttempts).toBe(1);
});
