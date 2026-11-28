import { expect, test } from "bun:test";
import { createDomainScope } from "../../../data/shared/domainScope";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import type { ContainerContentsPersistence } from "../containerPersistence";
import type { ContainerState } from "../remoteHydration";
import { rememberDestinationRole } from "../remoteHydration/destination/destinationRoleCache";
import type { ContainerContentsRootAdoptionInput } from "../runtime";
import { recoverStaleSessionRoot } from "./staleRootRecovery";

const ORGANIZATION_ID = "organization-1";

function remoteRoot(id: string): ContainerState {
  return {
    container: {
      effectiveAccessLevel: "admin",
      id,
      metadataDocumentId: `${id}-metadata`,
      organizationId: ORGANIZATION_ID,
      parentId: null,
      systemSlot: null,
    },
    record: {
      accessStateHash: `${id}-access-state`,
      documentId: `${id}-metadata`,
    },
  } as unknown as ContainerState;
}

function createCreatorGateFixture(rootId: string) {
  const adoptions: ContainerContentsRootAdoptionInput[] = [];
  const reassignments: Array<{
    fromContainerId: string;
    toContainerId: string;
  }> = [];
  const incidents: Array<{ error: unknown; operation: string }> = [];
  const execSql = (() => Promise.resolve([])) as ExecSql;
  const root = remoteRoot(rootId);
  const state = {
    containersById: new Map<string, ContainerState>([[rootId, root]]),
    persistence: {
      containerExists: async () => false,
      reassignContainerDocuments: async (
        _execSql: ExecSql,
        input: { fromContainerId: string; toContainerId: string },
      ) => {
        reassignments.push(input);
      },
    } as Pick<
      ContainerContentsPersistence,
      "containerExists" | "reassignContainerDocuments"
    >,
    rootLaneHydrated: true,
    runtime: {
      adoptRootContainer: (input: ContainerContentsRootAdoptionInput) => {
        adoptions.push(input);
        return true;
      },
      auth: {
        defaultOrganizationId: ORGANIZATION_ID,
        isAuthenticated: true,
        organizationId: ORGANIZATION_ID,
        rootContainerId: rootId,
        userId: "user-1",
      },
      infra: { execSql },
      state: {
        containerId: "deleted-local-root",
        domainScope: createDomainScope(),
      },
      util: {
        reportSecurityIncident: async (
          error: unknown,
          context: { operation: string },
        ) => {
          incidents.push({ error, operation: context.operation });
        },
      },
    },
  };
  return { adoptions, execSql, incidents, reassignments, root, state };
}

test("stale root recovery rejects a co-admin shared root created by another user and reports signer_mismatch", async () => {
  const fixture = createCreatorGateFixture("remote-root");
  rememberDestinationRole(fixture.execSql, fixture.root.container, {
    createSignerUserId: "attacker-user",
    metadataDocumentId: "remote-root-metadata",
    parentId: null,
    rootContainerId: "remote-root",
    rootCreateManifestHash: "attacker-root-genesis",
    rootCreateSignerUserId: "attacker-user",
    rootMetadataDocumentId: "remote-root-metadata",
    systemSlot: null,
  });

  await expect(recoverStaleSessionRoot(fixture.state)).resolves.toEqual({
    candidateCount: 1,
    reassigned: false,
    status: "unverified-target",
  });
  expect(fixture.adoptions).toEqual([]);
  expect(fixture.reassignments).toEqual([]);
  expect(fixture.incidents).toEqual([
    {
      error: expect.objectContaining({ code: "signer_mismatch" }),
      operation: "container.root.reconcile",
    },
  ]);
});

test("stale root recovery refuses an acknowledged root whose verified role is not cached", async () => {
  const fixture = createCreatorGateFixture("uncached-root");

  await expect(recoverStaleSessionRoot(fixture.state)).resolves.toEqual({
    candidateCount: 1,
    reassigned: false,
    status: "verification-pending",
  });
  expect(fixture.adoptions).toEqual([]);
  expect(fixture.reassignments).toEqual([]);
  expect(fixture.incidents).toEqual([]);
});
