import { expect, test } from "bun:test";
import { KeyingVerificationError } from "@tearleads/crypto";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import { CONTAINER_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import {
  createParentProjection,
  createParentProjectionUserKeyResolver,
} from "../../../../../test/helpers/data/containerFixtures";
import { containerContentsOrganizationHost } from "../../../../../test/helpers/workflows/containerContentsOrganizationHost";
import { createContainerContentsWorkflowRuntime } from "../../../../../test/helpers/workflows/containerContentsWorkflowRuntime";
import { withPrincipalPolicies } from "../../../../../test/helpers/workflows/principalPolicyServiceFixture";
import { createMemoryBlobStore } from "../../../../data/blobs/memoryBlobStore";
import { NO_CREATE_INTENT_HOLD } from "../../../../data/containers/shared/createIntentHoldMachine";
import { defaultDocumentProjectorRegistry } from "../../../../data/documents/documentKinds";
import { createDomainScope } from "../../../../data/shared/domainScope";
import type { ExecSql } from "../../../../data/sqlite/sqlSchema";
import {
  buildMaterializedContainerCreatePlan,
  childContainerWriterProjectionFromCreatePlan,
} from "../../../containers/child/create";
import {
  type ContainerCreateIntentRecord,
  defaultContainerContentsPersistence,
} from "../../containerPersistence";
import { createTestContainerState } from "../containerState.testFixtures";
import type { ContainerCreateIntentSyncState } from "../types";
import { syncPendingContainerCreateIntents } from "./createIntentSync";

test("stale container create identity failures do not report into a replacement", async () => {
  const integrityError = new KeyingVerificationError(
    "equivocation",
    "trusted identity changed",
  );
  const execSql: ExecSql = async () => [];
  const intent: ContainerCreateIntentRecord = {
    containerId: "child",
    createdAt: "2026-07-15T00:00:00.000Z",
    hold: NO_CREATE_INTENT_HOLD,
    id: "create-child",
    intentType: "container.create",
    lastAttemptedAt: null,
    lastError: null,
    parentContainerId: "parent",
    remoteContainerId: null,
    remoteMetadataAccessStateHash: null,
    remoteMetadataDocumentId: null,
    syncStatus: "pending",
    updatedAt: "2026-07-15T00:00:00.000Z",
  };
  const recordedErrors: string[] = [];
  const incidents: unknown[] = [];
  let current = true;
  let projectionRequests = 0;
  const persistence: ContainerCreateIntentSyncState["persistence"] = {
    ...defaultContainerContentsPersistence,
    listPendingCreateIntents: async () => [intent],
    recordCreateIntentRevisionError: async (
      _execSql: ExecSql,
      input: { message: string },
    ) => {
      recordedErrors.push(input.message);
    },
  };
  const state: ContainerCreateIntentSyncState = {
    containersById: new Map([
      [
        "child",
        createTestContainerState({
          id: "child",
          parentId: "parent",
          synced: false,
        }),
      ],
      [
        "parent",
        createTestContainerState({
          id: "parent",
          parentId: "root",
          synced: true,
        }),
      ],
    ]),
    persistence,
    resolveProjectionUserKey: async () => null,
    runtime: withPrincipalPolicies({
      organizations: containerContentsOrganizationHost,
      apiClient: createMockApiClient({
        getContainerWriterProjection: async () => {
          projectionRequests += 1;
          current = false;
          throw integrityError;
        },
      }),
      auth: {
        isAuthenticated: true,
        organizationId: "organization",
        userId: "user",
      },
      crypto: {
        encapsulationKeyPair: {
          secretKey: new Uint8Array(32),
        } as ContainerCreateIntentSyncState["runtime"]["crypto"]["encapsulationKeyPair"],
        signingFingerprint: "signing-fingerprint",
        signingKeyPair: {
          signingPrivateKey: new Uint8Array(32),
        } as ContainerCreateIntentSyncState["runtime"]["crypto"]["signingKeyPair"],
      },
      infra: {
        blobStore:
          {} as ContainerCreateIntentSyncState["runtime"]["infra"]["blobStore"],
        dbStatus: "ready",
        documentProjectors:
          {} as ContainerCreateIntentSyncState["runtime"]["infra"]["documentProjectors"],
        execSql,
      },
      resolveTrustedUserIdentity: async () => null,
      state: {
        containerId: "root",
        domainScope: createDomainScope(),
        events: [],
        online: true,
      },
      util: {
        log: () => {},
        reportSecurityIncident: async (error: unknown) => {
          incidents.push(error);
        },
      },
    }),
  };

  await expect(
    syncPendingContainerCreateIntents({
      host: {
        persistContainerState: async () => {
          throw new Error("unexpected persist");
        },
      },
      isCurrent: () => current,
      isRemoteSyncBlocked: () => false,
      requestRemoteReconciliation: () => {},
      state,
    }),
  ).resolves.toBe(0);
  expect(projectionRequests).toBe(1);
  expect(incidents).toEqual([]);
  expect(recordedErrors).toEqual([]);
});

test("container create sync heals lost-response conflicts with revision settlement", async () => {
  const parent = await createParentProjection();
  const parentContainerId = parent.projection.containerId;
  // The committed create this device signed; adoption verifies its lineage.
  const childProjection = childContainerWriterProjectionFromCreatePlan({
    materializedPlan: await buildMaterializedContainerCreatePlan({
      author: parent.author,
      parentProjection: parent.projection,
      parentSecretKey: parent.secretKey,
      trustedLocalProjection: true,
    }),
    parentProjection: parent.projection,
  });
  const childContainerId = childProjection.containerId;
  const { close, execSql } = await createTestExecSql(
    "container-create-intent-already-committed",
  );
  let submitCount = 0;
  let reported = false;
  const apiClient = createMockApiClient({
    // The create committed server-side but its response was lost; every
    // re-submit reports the manifest already exists.
    createContainerWithMetadataDocumentResult: async () => {
      submitCount += 1;
      return {
        code: CONTAINER_MUTATION_ERROR_CODES.manifestAlreadyExists,
        kind: "http" as const,
        message:
          "POST /containers/with-metadata-document: 409 Conflict: Container manifest already exists",
        method: "POST" as const,
        ok: false as const,
        path: "/containers/with-metadata-document",
        report: () => {
          reported = true;
        },
        status: 409,
        statusText: "Conflict",
      };
    },
    getContainerWriterProjection: async (containerId: string) =>
      containerId === parentContainerId
        ? parent.projection
        : containerId === childContainerId
          ? childProjection
          : null,
  });
  const runtime = createContainerContentsWorkflowRuntime({
    apiClient,
    auth: {
      isAuthenticated: true,
      organizationId: parent.projection.organizationId,
      userId: parent.userId,
    },
    crypto: {
      encapsulationKeyPair: {
        publicKey: parent.encapsulationPublicKey,
        secretKey: parent.secretKey,
      },
      signingFingerprint: parent.author.signerKeyFingerprint,
      signingKeyPair: {
        signingPrivateKey: parent.author.signerPrivateKey,
        signingPublicKey: parent.signingPublicKey,
      },
    },
    infra: {
      blobStore: createMemoryBlobStore(),
      dbStatus: "ready",
      documentProjectors: defaultDocumentProjectorRegistry,
      execSql,
    },
    resolveTrustedUserIdentity: async () => null,
    state: {
      containerId: parentContainerId,
      domainScope: createDomainScope(),
      events: [],
      online: true,
    },
    util: {
      log: () => undefined,
      reportSecurityIncident: async () => undefined,
    },
  });

  const childState = createTestContainerState({
    id: childContainerId,
    parentId: parentContainerId,
    synced: false,
  });
  const parentState = createTestContainerState({
    id: parentContainerId,
    parentId: "root",
    synced: true,
  });
  parentState.container.organizationId = parent.projection.organizationId;

  const intent: ContainerCreateIntentRecord = {
    containerId: childContainerId,
    createdAt: "2026-07-15T00:00:00.000Z",
    hold: NO_CREATE_INTENT_HOLD,
    id: "create-child",
    intentType: "container.create",
    lastAttemptedAt: null,
    lastError: null,
    parentContainerId,
    remoteContainerId: null,
    remoteMetadataAccessStateHash: null,
    remoteMetadataDocumentId: null,
    syncStatus: "pending",
    updatedAt: "2026-07-15T00:00:00.000Z",
  };
  const recordedErrors: string[] = [];
  const syncedIntents: string[] = [];
  const syncedPreviousParentIds: Array<string | null | undefined> = [];
  const reconciliationRequests: Array<string | null> = [];
  const persistence: ContainerCreateIntentSyncState["persistence"] = {
    ...defaultContainerContentsPersistence,
    listPendingCreateIntents: async () => [intent],
    recordCreateIntentRevisionError: async (
      _execSql: ExecSql,
      input: { message: string },
    ) => {
      recordedErrors.push(input.message);
    },
    markCreateIntentRevisionSynced: async (_execSql, input) => {
      syncedIntents.push(input.containerId);
      syncedPreviousParentIds.push(input.supersededMovePreviousParentId);
      return true;
    },
  };
  const state: ContainerCreateIntentSyncState = {
    containersById: new Map([
      [childContainerId, childState],
      [parentContainerId, parentState],
    ]),
    persistence,
    resolveProjectionUserKey: createParentProjectionUserKeyResolver(parent),
    runtime,
  };
  const host = {
    persistContainerState: async () => {
      throw new Error("unexpected persist for an already-committed container");
    },
  };

  try {
    // First pass: the re-submit hits the benign manifest-exists conflict. The
    // intent must be deferred quietly — no error recorded, no report(), nothing
    // marked synced yet — matching the "no errors anywhere" the user observed.
    const firstCreated = await syncPendingContainerCreateIntents({
      host,
      isCurrent: () => true,
      isRemoteSyncBlocked: () => false,
      requestRemoteReconciliation: (parentId) => {
        reconciliationRequests.push(parentId);
      },
      state,
    });
    expect(firstCreated).toBe(0);
    expect(submitCount).toBe(1);
    expect(reported).toBe(false);
    expect(recordedErrors).toEqual([]);
    expect(syncedIntents).toEqual([]);
    expect(reconciliationRequests).toEqual([parentContainerId]);

    // Hydration discovers the committed container and populates its remote
    // metadata state (both the record and the container row — see
    // upsertRemoteContainerState); the next pass marks the pending intent
    // synced.
    childState.record.documentId = `metadata-${childContainerId}`;
    childState.record.accessStateHash = `access-${childContainerId}`;
    childState.container.metadataDocumentId = `metadata-${childContainerId}`;

    const secondCreated = await syncPendingContainerCreateIntents({
      host,
      isCurrent: () => true,
      isRemoteSyncBlocked: () => false,
      requestRemoteReconciliation: (parentId) => {
        reconciliationRequests.push(parentId);
      },
      state,
    });
    expect(secondCreated).toBe(1);
    expect(syncedIntents).toEqual([childContainerId]);
    expect(syncedPreviousParentIds).toEqual([parentContainerId]);
    // No further submit and still no surfaced error across the whole recovery.
    expect(submitCount).toBe(1);
    expect(reported).toBe(false);
    expect(recordedErrors).toEqual([]);
    expect(reconciliationRequests).toEqual([parentContainerId]);
  } finally {
    close();
  }
});

test("container create sync keeps an intent pending while the container row lacks its metadata document id", async () => {
  const execSql: ExecSql = async () => [];
  const intent: ContainerCreateIntentRecord = {
    containerId: "child",
    createdAt: "2026-07-15T00:00:00.000Z",
    hold: NO_CREATE_INTENT_HOLD,
    id: "create-child",
    intentType: "container.create",
    lastAttemptedAt: null,
    lastError: null,
    parentContainerId: "parent",
    remoteContainerId: null,
    remoteMetadataAccessStateHash: null,
    remoteMetadataDocumentId: null,
    syncStatus: "pending",
    updatedAt: "2026-07-15T00:00:00.000Z",
  };
  const syncedIntents: string[] = [];
  const persistence: ContainerCreateIntentSyncState["persistence"] = {
    ...defaultContainerContentsPersistence,
    listPendingCreateIntents: async () => [intent],
    markCreateIntentRevisionSynced: async (_execSql, input) => {
      syncedIntents.push(input.containerId);
      return true;
    },
    recordCreateIntentRevisionError: async () => {
      throw new Error("unexpected intent error");
    },
  };
  // The dormant-metadata re-attach window (access_revoked,
  // docs/sync/edge-cases.md row 4) leaves the metadata record remote-backed
  // while the container row does not yet point at its metadata document. That
  // torn state must not read as "already synced": moveIntentSync in the same
  // pass still treats the container as local-only, so marking here would strand
  // the move.
  const childState = createTestContainerState({
    id: "child",
    parentId: "parent",
    synced: true,
  });
  childState.container.metadataDocumentId = "";
  const state: ContainerCreateIntentSyncState = {
    containersById: new Map([
      ["child", childState],
      [
        "parent",
        createTestContainerState({
          id: "parent",
          parentId: "root",
          synced: true,
        }),
      ],
    ]),
    persistence,
    resolveProjectionUserKey: async () => null,
    runtime: withPrincipalPolicies({
      organizations: containerContentsOrganizationHost,
      apiClient: {} as ContainerCreateIntentSyncState["runtime"]["apiClient"],
      auth: {
        isAuthenticated: true,
        organizationId: "organization",
        userId: "user",
      },
      crypto: {
        encapsulationKeyPair: {
          secretKey: new Uint8Array(32),
        } as ContainerCreateIntentSyncState["runtime"]["crypto"]["encapsulationKeyPair"],
        signingFingerprint: "signing-fingerprint",
        signingKeyPair: {
          signingPrivateKey: new Uint8Array(32),
        } as ContainerCreateIntentSyncState["runtime"]["crypto"]["signingKeyPair"],
      },
      infra: {
        blobStore:
          {} as ContainerCreateIntentSyncState["runtime"]["infra"]["blobStore"],
        dbStatus: "ready",
        documentProjectors:
          {} as ContainerCreateIntentSyncState["runtime"]["infra"]["documentProjectors"],
        execSql,
      },
      resolveTrustedUserIdentity: async () => null,
      state: {
        containerId: "root",
        domainScope: createDomainScope(),
        events: [],
        online: true,
      },
      util: {
        log: () => {},
        reportSecurityIncident: async () => undefined,
      },
    }),
  };

  const created = await syncPendingContainerCreateIntents({
    host: {
      persistContainerState: async () => {
        throw new Error("unexpected persist");
      },
    },
    isCurrent: () => true,
    isRemoteSyncBlocked: () => true,
    requestRemoteReconciliation: () => {},
    state,
  });

  expect(created).toBe(0);
  expect(syncedIntents).toEqual([]);
});
