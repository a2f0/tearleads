import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  transparencyLogEntries,
  transparencyLogPendingLeaves,
} from "@tearleads/api-shared/schema";
import {
  isContainerCreateWithMetadataDocumentResponse,
  isDocumentCreateResponse,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { buildBind } from "../../../test/helpers/blobs/blobAttachmentKit";
import { stageBlobEnvelopeFixture } from "../../../test/helpers/blobs/stagedBlobEnvelope";
import {
  buildCreateRequest,
  withMetadataDocumentForCreate,
} from "../../../test/helpers/containers/containerCreateRequests";
import { loadPrincipalPoliciesForContainerPaths } from "../../../test/helpers/containers/containerMutationRotations";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documents/documentAcknowledgementFixture";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  bootstrapRoot,
  createDocumentRequest,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { createGroupRequest } from "../../../test/helpers/organizations/organizationGroup";
import { loadVerifiedPrincipalPolicy } from "../../../test/helpers/principals/principalPolicy";
import {
  buildManagedGroupGrantMutation,
  signGroupSuccessor,
  submitSuccessor,
} from "../../../test/helpers/principals/rotatedReadGroupGrant";
import { createTransparencyLogRuntime } from "../../../test/helpers/transparency/transparencyLogFixtures";
import {
  createWitnessedTransparencyRouteApp,
  registerActorInTransparencyLog,
  transparencyAuthHeaders,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import { createRouteApp } from "../../routeApp";
import type { ApiServiceRuntime } from "../../services/runtime";

type PinnedCheckpoint = { readonly root: string; readonly size: number };
type RouteApp = ReturnType<typeof createRouteApp>;
type WitnessedSetup = Awaited<
  ReturnType<typeof createWitnessedTransparencyRouteApp>
>;
type TransparencyActor = Awaited<
  ReturnType<typeof registerActorInTransparencyLog>
>;
type BootstrappedRoot = Awaited<ReturnType<typeof bootstrapRoot>>;

interface PinnedPostFixtureInput {
  readonly postJson: (path: string, body: unknown) => Promise<unknown>;
  readonly root: BootstrappedRoot;
  readonly verifyAndAdvancePin?: (
    envelope: unknown,
    minInclusions: number,
  ) => Promise<unknown>;
}

async function requestTransparencyJson(
  app: RouteApp,
  path: string,
  init: RequestInit,
  expectedStatus = 200,
) {
  const res = await app.request(path, init);
  expect(res.status, `${path}: ${await res.clone().text()}`).toBe(
    expectedStatus,
  );
  return res.json();
}

export async function postTransparencyJson(
  app: RouteApp,
  token: string,
  path: string,
  body: unknown,
  expectedStatus = 200,
) {
  return requestTransparencyJson(
    app,
    path,
    {
      body: JSON.stringify(body),
      headers: transparencyAuthHeaders(token, undefined, true),
      method: "POST",
    },
    expectedStatus,
  );
}

export async function getTransparencyJson(
  app: RouteApp,
  token: string,
  path: string,
) {
  return requestTransparencyJson(app, path, {
    headers: transparencyAuthHeaders(token),
    method: "GET",
  });
}

function createPinnedTransparencyClient(input: {
  readonly app: RouteApp;
  readonly provisioned: WitnessedSetup["provisioned"];
  readonly token: string;
  readonly witness: WitnessedSetup["witness"];
}) {
  const { app, provisioned, token, witness } = input;
  let pinnedSeen: PinnedCheckpoint | undefined;
  let pinnedWitnessed: PinnedCheckpoint | undefined;

  const pinnedHeaders = (jsonBody: boolean) =>
    transparencyAuthHeaders(
      token,
      pinnedSeen && pinnedWitnessed
        ? {
            [provisioned.logId]: {
              seenTreeSize: pinnedSeen.size,
              witnessedTreeSize: pinnedWitnessed.size,
            },
          }
        : undefined,
      jsonBody,
    );

  const postJson = (path: string, body: unknown) =>
    requestTransparencyJson(app, path, {
      body: JSON.stringify(body),
      headers: pinnedHeaders(true),
      method: "POST",
    });

  const getJson = (path: string) =>
    requestTransparencyJson(app, path, {
      headers: pinnedHeaders(false),
      method: "GET",
    });

  const verifyAndAdvancePin = async (
    envelope: unknown,
    minInclusions: number,
  ) => {
    const bundle = await verifyProofEnvelopeInRust({
      envelope,
      minInclusions,
      pinnedSeen,
      pinnedWitnessed,
      provisioned,
      witness,
    });
    pinnedSeen = {
      root: bundle.currentCheckpoint.logRoot,
      size: bundle.currentCheckpoint.treeSize,
    };
    pinnedWitnessed = {
      root: bundle.witnessedCheckpoint.logRoot,
      size: bundle.witnessedCheckpoint.treeSize,
    };
    return bundle;
  };

  return { getJson, postJson, verifyAndAdvancePin };
}

export async function setupPinnedTransparencyActor(
  prefix: string,
  seedByte: number,
  options?: { readonly baseRuntime?: ApiServiceRuntime },
) {
  const witnessed = await createWitnessedTransparencyRouteApp(prefix, seedByte);
  const runtime = createTransparencyLogRuntime(
    witnessed.provisioned,
    options?.baseRuntime ? { baseRuntime: options.baseRuntime } : undefined,
  );
  const app = options?.baseRuntime
    ? createRouteApp({ runtime })
    : witnessed.app;
  const alice = await registerActorInTransparencyLog(app);
  const root = await bootstrapRoot(alice);
  const orgId = asVerifiedContainerManifest(root.bundle).state.organizationId;
  const client = createPinnedTransparencyClient({
    app,
    provisioned: witnessed.provisioned,
    token: alice.token,
    witness: witnessed.witness,
  });
  return {
    ...client,
    alice,
    app,
    orgId,
    provisioned: witnessed.provisioned,
    root,
    runtime,
  };
}

export function buildReadOnlySyncPullBody(doc: {
  readonly contentKeyEpoch: number;
  readonly manifestHash: string;
  readonly targetHash: string;
}) {
  return {
    contentKeyEpoch: doc.contentKeyEpoch,
    expectedLinkSetManifestHash: doc.manifestHash,
    expectedTargetHash: doc.targetHash,
    localVersionVector: null,
    outgoingUpdates: [],
    supportsPullPagination: true,
  };
}

export function buildDocumentPullsQueryBody(
  docs: readonly {
    readonly contentKeyEpoch: number;
    readonly id: string;
    readonly manifestHash: string;
    readonly targetHash: string;
  }[],
) {
  return {
    items: docs.map((doc) => ({
      contentKeyEpoch: doc.contentKeyEpoch,
      documentId: doc.id,
      expectedLinkSetManifestHash: doc.manifestHash,
      expectedTargetHash: doc.targetHash,
      localVersionVector: null,
      supportsPullPagination: true as const,
    })),
  };
}

export async function deleteLoggedObjectKey(
  logId: string,
  objectKey: string,
): Promise<void> {
  await db
    .delete(transparencyLogEntries)
    .where(
      and(
        eq(transparencyLogEntries.logId, logId),
        eq(transparencyLogEntries.objectKey, objectKey),
      ),
    );
  await db
    .delete(transparencyLogPendingLeaves)
    .where(
      and(
        eq(transparencyLogPendingLeaves.logId, logId),
        eq(transparencyLogPendingLeaves.objectKey, objectKey),
      ),
    );
}

export async function buildChildWithMetadataBody(
  root: BootstrappedRoot,
  actor: TransparencyActor,
) {
  const containerId = crypto.randomUUID();
  const body = await withMetadataDocumentForCreate({
    container: await buildCreateRequest({
      containerId,
      parent: root.bundle,
      parentKekState: root.kekState,
      signer: actor,
    }),
    parent: root.bundle,
    signer: actor,
  });
  return { body, containerId };
}

async function postAndVerifyResponse<
  T extends { readonly transparencyProof?: unknown },
>(input: {
  readonly body: unknown;
  readonly guard: (value: unknown) => value is T;
  readonly minInclusions: number;
  readonly path: string;
  readonly postJson: (path: string, body: unknown) => Promise<unknown>;
  readonly verifyAndAdvancePin?:
    | ((envelope: unknown, minInclusions: number) => Promise<unknown>)
    | undefined;
}): Promise<T> {
  const created = await input.postJson(input.path, input.body);
  expect(input.guard(created)).toBe(true);
  if (!input.guard(created)) {
    throw new Error(`Unexpected response from ${input.path}`);
  }
  if (input.verifyAndAdvancePin) {
    await input.verifyAndAdvancePin(
      created.transparencyProof,
      input.minInclusions,
    );
  }
  return created;
}

export async function createChildContainerWithMetadata(
  input: PinnedPostFixtureInput & { readonly actor: TransparencyActor },
) {
  const { body, containerId } = await buildChildWithMetadataBody(
    input.root,
    input.actor,
  );
  const created = await postAndVerifyResponse({
    body,
    guard: isContainerCreateWithMetadataDocumentResponse,
    minInclusions: 3,
    path: "/containers/with-metadata-document",
    postJson: input.postJson,
    verifyAndAdvancePin: input.verifyAndAdvancePin,
  });
  return {
    bundle: await accessManifestFromContainerResponse(created.container),
    containerId,
    created,
    kek: await kekStateFromContainerResponse(created.container),
    metadataDocumentId: created.metadataDocument.id,
  };
}

export async function createDocumentViaPost(
  input: PinnedPostFixtureInput & { readonly owner: TransparencyActor },
) {
  const req = await createDocumentRequest({
    owner: input.owner,
    root: input.root,
  });
  const created = await postAndVerifyResponse({
    body: req,
    guard: isDocumentCreateResponse,
    minInclusions: 2,
    path: "/documents",
    postJson: input.postJson,
    verifyAndAdvancePin: input.verifyAndAdvancePin,
  });
  return withDocumentMutationArtifacts(req, created);
}

export async function setupTransparencyActorWithDocument(app: RouteApp) {
  const alice = await registerActorInTransparencyLog(app);
  const root = await bootstrapRoot(alice);
  const orgId = asVerifiedContainerManifest(root.bundle).state.organizationId;
  const doc = await createDocumentViaPost({
    owner: alice,
    postJson: (path, body) =>
      postTransparencyJson(app, alice.token, path, body),
    root,
  });
  return { alice, doc, orgId, root };
}

export async function stageAndBuildAttachmentBind(input: {
  readonly document: Parameters<typeof buildBind>[0]["document"];
  readonly expectedBindingId?: string;
  readonly owner: TransparencyActor;
  readonly root: BootstrappedRoot;
  readonly runtime: ApiServiceRuntime;
  readonly slotId: string;
}) {
  const blobId = crypto.randomUUID();
  const staged = await stageBlobEnvelopeFixture(input.runtime, {
    blobId,
    owner: input.owner,
  });
  const bind = await buildBind({
    blobId,
    document: input.document,
    ...(input.expectedBindingId !== undefined
      ? { expectedBindingId: input.expectedBindingId }
      : {}),
    owner: input.owner,
    root: input.root,
    slotId: input.slotId,
    stagedBlob: { sha256: staged.sha256, stageId: staged.stageId },
  });
  return { bind, blobId };
}

export async function grantReadGroupToContainer(input: {
  readonly actor: TransparencyActor;
  readonly app: RouteApp;
  readonly container: {
    readonly bundle: Awaited<
      ReturnType<typeof accessManifestFromContainerResponse>
    >;
    readonly containerId: string;
    readonly kek: Awaited<ReturnType<typeof kekStateFromContainerResponse>>;
  };
  readonly groupName: string;
  readonly organizationId: string;
  readonly parentKekState: BootstrappedRoot["kekState"];
  readonly plaintextKekFill: number;
  readonly postGroup?: (path: string, body: unknown) => Promise<unknown>;
  readonly previousContainerPath: readonly BootstrappedRoot["bundle"][];
}) {
  const groupId = crypto.randomUUID();
  const groupPayload = await createGroupRequest({
    actor: input.actor,
    groupId,
    includeActorAsAdmin: true,
    name: input.groupName,
  });
  const groupPath = `/organizations/${input.organizationId}/groups`;
  if (input.postGroup) {
    await input.postGroup(groupPath, groupPayload);
  } else {
    await postTransparencyJson(
      input.app,
      input.actor.token,
      groupPath,
      groupPayload,
    );
  }
  const groupPolicy = await loadVerifiedPrincipalPolicy(db, "group", groupId);
  const granted = await signGroupSuccessor({
    actor: input.actor,
    current: groupPolicy,
    grants: [{ accessLevel: "read", containerId: input.container.containerId }],
  });
  const mutationResponse = await submitSuccessor({
    actor: input.actor,
    containerMutation: await buildManagedGroupGrantMutation({
      accessLevel: "read",
      actor: input.actor,
      container: {
        bundle: input.container.bundle,
        kekState: input.container.kek,
        plaintextKek: new Uint8Array(32).fill(input.plaintextKekFill),
      },
      parentKekState: input.parentKekState,
      policy: granted.policy,
      previousContainerPath: [...input.previousContainerPath],
      principalPolicies: await loadPrincipalPoliciesForContainerPaths([
        [...input.previousContainerPath],
      ]),
    }),
    groupId,
    organizationId: input.organizationId,
    request: (path, init) => input.app.request(path, init),
    successor: granted,
  });
  return { groupId, mutationResponse };
}
