import {
  type createContainerContentsStore as createExplorerStore,
  createInitializedContainerMetadataDocument,
} from "@tearleads/client-sdk";
import type { ExecSql } from "@tearleads/client-sdk/sqlite";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  asContainerMutationFixture,
  createContainerParentLaneBatchMock,
  type createMockApiClient,
} from "@tearleads/test-utils";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import {
  createExplorerMetadataContainerProjection,
  type ExplorerRuntimePatch,
  type ListedContainer,
  listContainersResponse,
  listedContainer,
  saveContainer,
  saveDocumentRecord,
  type TestRuntime,
} from "./explorerProviderFixtures";
import { createExplorerContainerApiHarness } from "./explorerProviderHarness";
import { runtimeWithPatch } from "./explorerRuntimePatch";

const SESSION_USER_ID = "user-1";

type ExplorerSession = Awaited<ReturnType<typeof createExplorerSession>>;

/**
 * The signed-in user ("user-1") of one organization. Its keys sign every
 * projection it makes, and `getUserIdentity` resolves any user to them.
 */
export async function createExplorerSession(organizationId: string) {
  const localKeyPair = generateKemSeedAndKeyPair();
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const signingFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  const runtimePatch: ExplorerRuntimePatch = {
    encapsulationKeyPair: localKeyPair,
    isAuthenticated: true,
    online: true,
    organizationId,
    signingFingerprint,
    signingKeyPair,
    userId: SESSION_USER_ID,
  };
  return {
    getUserIdentity: async (requestedUserId: string) => ({
      encapsulationKeyFingerprint: await toFingerprint(localKeyPair.publicKey),
      encapsulationPublicKey: bytesToBase64(localKeyPair.publicKey),
      signingKeyFingerprint: signingFingerprint,
      signingPublicKey: bytesToBase64(signingKeyPair.signingPublicKey),
      userId: requestedUserId,
    }),
    projection: (
      containerId: string,
      options: {
        readonly metadataDocumentId?: string;
        readonly parentProjection?: ContainerWriterProjectionResponse;
      } = {},
    ) =>
      createExplorerMetadataContainerProjection({
        ...options,
        containerId,
        encapsulationPublicKey: localKeyPair.publicKey,
        organizationId,
        signerKeyFingerprint: signingFingerprint,
        signerPrivateKey: signingKeyPair.signingPrivateKey,
        userId: SESSION_USER_ID,
      }),
    /** The authenticated, online runtime fields of this session. */
    runtimePatch,
  };
}

type SavedContainer = Parameters<typeof saveContainer>[1];
type LocalContainerFields = Pick<
  SavedContainer,
  "effectiveAccessLevel" | "name"
> & {
  /** When this device last wrote the container and its metadata. */
  readonly localUpdatedAt: string;
};

/**
 * Saves a container with its initialized metadata document at access epoch 1.
 * A container given server timestamps records them as its last sync.
 */
async function saveContainerWithMetadata(
  execSql: ExecSql,
  input: LocalContainerFields &
    Pick<
      ListedContainer,
      | "id"
      | "metadataAccessStateHash"
      | "metadataDocumentId"
      | "organizationId"
      | "parentId"
    > & {
      readonly serverTimestamps?: Pick<
        ListedContainer,
        "createdAt" | "updatedAt"
      >;
    },
): Promise<void> {
  const { initialUpdate } = await createInitializedContainerMetadataDocument(
    input.id,
    { icon: null, name: input.name },
  );
  await saveContainer(
    execSql,
    {
      ...(input.effectiveAccessLevel === undefined
        ? {}
        : { effectiveAccessLevel: input.effectiveAccessLevel }),
      icon: null,
      id: input.id,
      metadataDocumentId: input.metadataDocumentId,
      name: input.name,
      organizationId: input.organizationId,
      parentId: input.parentId,
    },
    input.serverTimestamps === undefined
      ? undefined
      : {
          localUpdatedAt: input.localUpdatedAt,
          serverTimestamps: {
            createdAt: input.serverTimestamps.createdAt,
            updatedAt: input.serverTimestamps.updatedAt,
          },
        },
  );
  await saveDocumentRecord(
    execSql,
    { appKind: "container-metadata", localId: input.id },
    {
      accessEpoch: 1,
      accessStateHash: input.metadataAccessStateHash,
      documentId: input.metadataDocumentId,
      id: input.id,
      lastCommitLsn: null,
      metadataUpdates: bytesToBase64(initialUpdate),
      snapshotEndVersion: "",
    },
    input.localUpdatedAt,
  );
}

/** Saves "/" as "root-container" of "org-1", as an earlier session left it. */
export function saveLocalRootContainer(
  execSql: ExecSql,
  metadataAccessStateHash: string,
): Promise<void> {
  return saveContainerWithMetadata(execSql, {
    id: "root-container",
    localUpdatedAt: "2026-04-25T00:00:00.000Z",
    metadataAccessStateHash,
    metadataDocumentId: "root-metadata-document",
    name: "/",
    organizationId: "org-1",
    parentId: null,
  });
}

/** Saves a listed container as a sync of that listing left it locally. */
export function saveListedContainer(
  execSql: ExecSql,
  listed: ListedContainer,
  local: LocalContainerFields,
): Promise<void> {
  return saveContainerWithMetadata(execSql, {
    ...local,
    id: listed.id,
    metadataAccessStateHash: listed.metadataAccessStateHash,
    metadataDocumentId: listed.metadataDocumentId,
    organizationId: listed.organizationId,
    parentId: listed.parentId,
    serverTimestamps: listed,
  });
}

/** Lists the children of each requested parent; the root lane lists roots. */
export function createContainerTreeLanes(
  containers: readonly ListedContainer[],
) {
  return createContainerParentLaneBatchMock(async ({ parentId }) =>
    listContainersResponse(
      containers.filter(
        (container) => container.parentId === (parentId ?? null),
      ),
    ),
  );
}

type ExplorerStore = ReturnType<typeof createExplorerStore>;

/** Terminates each store's database, then closes the runtime. */
export function closeExplorerRuntime(
  runtime: TestRuntime,
  ...stores: ReadonlyArray<ExplorerStore | null>
): void {
  for (const store of stores) {
    store?.updateRuntime(runtimeWithPatch(runtime, { dbStatus: "terminated" }));
  }
  runtime.close();
}

function listedMoveContainer(
  id: string,
  parentId: string | null,
  accessStatePrefix: string,
): ListedContainer {
  return listedContainer({
    id,
    metadataAccessEpoch: 1,
    metadataAccessStateHash: `${accessStatePrefix}-access-state-hash-1`,
    metadataDocumentId: `${id}-metadata-document`,
    organizationId: "org-1",
    parentId,
  });
}

/**
 * Root, parents A and B, and a child under A in "org-1", signed by the session
 * and listed on every lane. A move through `apiClient` updates that listing;
 * `listed` keeps each container as first listed.
 */
export async function createExplorerMoveFixture(
  session: ExplorerSession,
): Promise<{
  apiClient: NonNullable<Parameters<typeof createMockApiClient>[0]>;
  harness: ReturnType<typeof createExplorerContainerApiHarness>;
  listed: Record<"child" | "parentA" | "parentB" | "root", ListedContainer>;
}> {
  const root = await session.projection("root-container");
  const parentA = await session.projection("parent-a", {
    parentProjection: root,
  });
  const parentB = await session.projection("parent-b", {
    parentProjection: root,
  });
  const child = await session.projection("child-container", {
    parentProjection: parentA,
  });
  const harness = createExplorerContainerApiHarness([
    root,
    parentA,
    parentB,
    child,
  ]);
  const listed = {
    root: listedMoveContainer("root-container", null, "root"),
    parentA: listedMoveContainer("parent-a", "root-container", "parent-a"),
    parentB: listedMoveContainer("parent-b", "root-container", "parent-b"),
    child: listedMoveContainer("child-container", "parent-a", "child"),
  };
  let remoteContainers = [
    listed.root,
    listed.parentA,
    listed.parentB,
    listed.child,
  ];
  const moveContainer: typeof harness.apiClient.moveContainer = async (
    containerId,
    request,
  ) => {
    const response = await harness.apiClient.moveContainer(
      containerId,
      request,
    );
    if (response) {
      remoteContainers = remoteContainers.map((container) =>
        container.id === containerId
          ? {
              ...container,
              metadataAccessEpoch: response.manifestHead.epoch,
              metadataAccessStateHash: response.manifestHead.manifestHash,
              metadataDocumentId: String(
                Reflect.get(
                  asContainerMutationFixture(response).accessManifest.state,
                  "metadataDocumentId",
                ),
              ),
              parentId: response.parentId,
            }
          : container,
      );
    }
    return response;
  };
  return {
    apiClient: {
      ...harness.apiClient,
      listContainerParentLanes: createContainerParentLaneBatchMock(async () =>
        listContainersResponse(remoteContainers),
      ),
      moveContainer,
    },
    harness,
    listed,
  };
}
