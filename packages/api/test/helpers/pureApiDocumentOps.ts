import {
  computeAccessManifestHash,
  computeDocumentContentKeyTargetHash,
  type DocumentLinkAccessEventBody,
  type DocumentLinkSetManifestState,
  deriveDocumentLinkSetManifest,
  type VerifiedContainerKekState,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import {
  type AccessManifestBundleWire,
  type ContainerMutationRequest,
  type DocumentLinkSetMutationRequest,
  DocumentLinkSetMutationRequestSchema,
  DocumentSyncRequestSchema,
} from "@tearleads/validators/request";
import type {
  DocumentLinkSetMutationResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import { routeApp } from "../../src/routeApp";
import {
  asVerifiedContainerManifest,
  buildRekeyRequest,
} from "./containerMutationRotations";
import { postJson } from "./containerMutationRoutes";
import { contentKeyEnvelopeFixture } from "./contentKeyEnvelope";
import type { CreatedDocumentFixture } from "./documentAcknowledgementFixture";
import { createSignedDocumentSyncRequest } from "./documentUpdateRequests";
import { createSignedAccessEvent } from "./keyingWriterProjectionCore";
import { createDocument } from "./keyingWriterProjectionDocument";
import {
  deriveRotatedContainerState,
  fetchContainerProjection,
} from "./pureApiContainerOps";
import {
  decodeServedDocumentProjection,
  queryDocumentWriterProjectionRequest,
} from "./servedWriterProjection";
import { buildSignedDocumentContentKeyBundleArtifacts } from "./signedDocumentContentKeyBundleFixture";

export async function fetchDocumentProjection(
  user: TestUser,
  documentId: string,
): Promise<DocumentWriterProjectionResponse> {
  const response = await queryDocumentWriterProjectionRequest(
    documentId,
    user.token,
  );
  if (response.status !== 200) {
    throw new Error(
      `Document projection query failed (${response.status}): ${await response.text()}`,
    );
  }
  return decodeServedDocumentProjection(await response.json());
}

export async function createPureApiDocument(input: {
  readonly containerId: string;
  readonly owner: TestUser;
}): Promise<CreatedDocumentFixture & { readonly documentId: string }> {
  const target = await fetchContainerProjection(input.owner, input.containerId);
  const created = await createDocument({
    containerPath: target.path,
    owner: input.owner,
    root: {
      bundle: target.bundle,
      kekState: target.kekState,
      principalPolicies: [],
    },
  });
  return { ...created, documentId: created.id };
}

export async function linkPureApiDocument(input: {
  readonly blobRewraps?: DocumentLinkAccessEventBody["blobRewraps"];
  readonly documentId: string;
  readonly owner: TestUser;
  readonly targetContainerId: string;
}): Promise<DocumentLinkSetMutationResponse> {
  const [projection, target] = await Promise.all([
    fetchDocumentProjection(input.owner, input.documentId),
    fetchContainerProjection(input.owner, input.targetContainerId),
  ]);
  const prevBundle = projection.documentManifest;
  const prevState = prevBundle.state;
  const organizationId = String(Reflect.get(prevState, "organizationId"));
  const prevEpoch = Number(Reflect.get(prevState, "epoch"));
  const prevLinked = Array.isArray(Reflect.get(prevState, "linkedContainerIds"))
    ? (Reflect.get(prevState, "linkedContainerIds") as string[])
    : [];
  const authPaths = projection.authorizingContainerPaths;
  const depHashes = [
    ...new Set([
      ...authPaths.flatMap((path) => path.path.map((b) => b.manifestHash)),
      ...target.path.map((b) => b.manifestHash),
    ]),
  ];
  const body: DocumentLinkAccessEventBody = {
    blobRewraps: input.blobRewraps ?? [],
    containerId: input.targetContainerId,
    containerManifestHash: target.bundle.manifestHash,
    eventType: "document.link",
  };
  const event = await createSignedAccessEvent({
    body,
    dependencyManifestHashes: depHashes,
    objectId: input.documentId,
    objectKind: "document",
    organizationId,
    previousManifestHash: prevBundle.manifestHash,
    signer: input.owner,
  });
  const state: DocumentLinkSetManifestState = {
    documentId: input.documentId,
    epoch: prevEpoch + 1,
    eventHash: event.eventHash,
    linkedContainerIds: [...new Set([...prevLinked, input.targetContainerId])],
    organizationId,
    previousManifestHash: prevBundle.manifestHash,
    version: 1,
  };
  const manifest = await deriveDocumentLinkSetManifest(state);
  const manifestHash = await computeAccessManifestHash(manifest);

  const existingTargets = projection.contentKeyBundle.targets.map((entry) => ({
    containerId: entry.containerId,
    containerKeyEpoch: entry.containerKeyEpoch,
    containerKeyEpochId: entry.containerKeyEpochId,
    containerManifestHash: entry.containerManifestHash,
    wrappedKey: entry.wrappedKey,
    wrappingMetadata: entry.wrappingMetadata,
  }));
  const newTarget = {
    containerId: input.targetContainerId,
    containerKeyEpoch: target.kekState.containerKeyEpoch,
    containerKeyEpochId: target.kekState.containerKeyEpochId,
    containerManifestHash: target.bundle.manifestHash,
    ...contentKeyEnvelopeFixture(
      "Document",
      `document-key:${input.documentId}:${input.targetContainerId}`,
    ),
  };
  const allTargets = [...existingTargets, newTarget];
  const targetHash = await computeDocumentContentKeyTargetHash(
    allTargets.map((entry) => ({
      containerId: entry.containerId,
      containerKeyEpoch: entry.containerKeyEpoch,
      containerKeyEpochId: entry.containerKeyEpochId,
      containerManifestHash: entry.containerManifestHash,
    })),
  );
  const authorizingContainerPathRefs = authPaths.map((entry) =>
    entry.path.map((bundle) => ({
      containerId: asVerifiedContainerManifest(
        bundle as unknown as AccessManifestBundleWire,
      ).state.containerId,
      manifestHash: bundle.manifestHash,
    })),
  );
  const request: DocumentLinkSetMutationRequest = {
    authorizingContainerPathRefs,
    body: body as unknown as Record<string, unknown>,
    contentKeyBundle: {
      contentKeyCommitment: projection.contentKeyBundle.contentKeyCommitment,
      contentKeyEpoch: projection.contentKeyBundle.contentKeyEpoch,
      linkSetManifestHash: manifestHash,
      targetHash,
      targets: allTargets,
    },
    event: event.event as unknown as Record<string, unknown>,
    expectedManifestHash: manifestHash,
    targetContainerPathRefs: target.path.map((bundle) => ({
      containerId: asVerifiedContainerManifest(bundle).state.containerId,
      manifestHash: bundle.manifestHash,
    })),
  };
  const response = await postJson({
    path: `/documents/${input.documentId}/link`,
    request,
    token: input.owner.token,
  });
  if (response.status !== 200) {
    const parsed = DocumentLinkSetMutationRequestSchema.safeParse(request);
    const detail = parsed.success
      ? ""
      : ` schema=${JSON.stringify(parsed.error.issues)}`;
    throw new Error(
      `Document link failed (${response.status}): ${await response.text()}${detail}`,
    );
  }
  return (await response.json()) as DocumentLinkSetMutationResponse;
}

async function buildSyncInlineContainerRekeys(
  projection: DocumentWriterProjectionResponse,
  writer: TestUser,
): Promise<{
  readonly inlineRekeys: ContainerMutationRequest[];
  readonly updatedBundles: Map<string, AccessManifestBundleWire>;
  readonly updatedKeks: Map<string, VerifiedContainerKekState>;
}> {
  const updatedBundles = new Map<string, AccessManifestBundleWire>();
  const updatedKeks = new Map<string, VerifiedContainerKekState>();
  const inlineRekeys: ContainerMutationRequest[] = [];
  for (const authPath of projection.authorizingContainerPaths) {
    const path =
      authPath.path as unknown as readonly AccessManifestBundleWire[];
    const keks =
      authPath.containerKeks as unknown as readonly VerifiedContainerKekState[];
    for (let index = 1; index < keks.length; index += 1) {
      const level = keks[index];
      const prevParent = keks[index - 1];
      if (!level || !prevParent) continue;
      const parentKek = updatedKeks.get(prevParent.containerId) ?? prevParent;
      if (
        level.parentContainerKeyEpochId === parentKek.containerKeyEpochId ||
        updatedBundles.has(level.containerId)
      ) {
        continue;
      }
      const currentSlice = path
        .slice(0, index + 1)
        .map(
          (entry) =>
            updatedBundles.get(
              asVerifiedContainerManifest(entry).state.containerId,
            ) ?? entry,
        );
      const levelBundle = path[index];
      if (!levelBundle) continue;
      const rekeyRequest = await buildRekeyRequest({
        parentKekState: parentKek,
        previous: levelBundle,
        previousContainerPath: currentSlice,
        previousKekState: level,
        signer: writer,
      });
      const rotated = await deriveRotatedContainerState({
        parentBundle: currentSlice.at(-2) ?? null,
        parentKekState: parentKek,
        paths: [currentSlice],
        previous: levelBundle,
        request: rekeyRequest,
      });
      updatedBundles.set(level.containerId, rotated.bundle);
      updatedKeks.set(level.containerId, rotated.kekState);
      inlineRekeys.push(rekeyRequest);
    }
  }
  return { inlineRekeys, updatedBundles, updatedKeks };
}

export async function syncPureApiDocument(input: {
  readonly documentId: string;
  readonly repairStaleContainers?: boolean;
  readonly writer: TestUser;
}): Promise<{
  readonly body: unknown;
  readonly status: number;
  readonly updateId: string;
}> {
  const projection = await fetchDocumentProjection(
    input.writer,
    input.documentId,
  );
  const { inlineRekeys, updatedBundles, updatedKeks } =
    input.repairStaleContainers
      ? await buildSyncInlineContainerRekeys(projection, input.writer)
      : {
          inlineRekeys: [] as ContainerMutationRequest[],
          updatedBundles: new Map<string, AccessManifestBundleWire>(),
          updatedKeks: new Map<string, VerifiedContainerKekState>(),
        };

  const authorizingContainerPathRefs = projection.authorizingContainerPaths.map(
    (authPath) =>
      authPath.path.map((entry) => {
        const wire = entry as unknown as AccessManifestBundleWire;
        const containerId = asVerifiedContainerManifest(wire).state.containerId;
        const current = updatedBundles.get(containerId) ?? wire;
        return {
          containerId,
          manifestHash: current.manifestHash,
        };
      }),
  );

  // Build updated targets if any authorizing container was repaired or bundle is stale.
  const latestLevelByContainerId = new Map<
    string,
    {
      readonly containerId: string;
      readonly containerKeyEpoch: number;
      readonly containerKeyEpochId: string;
      readonly containerManifestHash: string;
    }
  >();
  for (const authPath of projection.authorizingContainerPaths) {
    const tailBundle = authPath.path.at(-1) as unknown as
      | AccessManifestBundleWire
      | undefined;
    const tailKek = authPath.containerKeks.at(-1);
    if (!tailBundle || !tailKek) continue;
    const containerId = tailKek.containerId;
    const rotatedBundle = updatedBundles.get(containerId);
    const rotatedKek = updatedKeks.get(containerId);
    latestLevelByContainerId.set(containerId, {
      containerId,
      containerKeyEpoch:
        rotatedKek?.containerKeyEpoch ?? tailKek.containerKeyEpoch,
      containerKeyEpochId:
        rotatedKek?.containerKeyEpochId ?? tailKek.containerKeyEpochId,
      containerManifestHash:
        rotatedBundle?.manifestHash ?? tailBundle.manifestHash,
    });
  }
  for (const pubPath of projection.linkedContainerPublicPaths ?? []) {
    const tailBundle = pubPath.path.at(-1);
    if (!tailBundle) continue;
    const tailState = asVerifiedContainerManifest(
      tailBundle as unknown as AccessManifestBundleWire,
    ).state;
    if (!tailState.containerKeyEpochId) continue;
    if (!latestLevelByContainerId.has(pubPath.containerId)) {
      latestLevelByContainerId.set(pubPath.containerId, {
        containerId: pubPath.containerId,
        containerKeyEpoch: pubPath.containerKeyEpoch,
        containerKeyEpochId: tailState.containerKeyEpochId,
        containerManifestHash: tailBundle.manifestHash,
      });
    }
  }

  const existingBundle = projection.contentKeyBundle;
  const targetsChanged = existingBundle.targets.some((target) => {
    const latest = latestLevelByContainerId.get(target.containerId);
    return (
      latest !== undefined &&
      (latest.containerManifestHash !== target.containerManifestHash ||
        latest.containerKeyEpochId !== target.containerKeyEpochId)
    );
  });
  const includeContentKeyBundle =
    targetsChanged ||
    projection.contentKeyBundleStale === true ||
    inlineRekeys.length > 0;

  let contentKeyBundle: CreatedDocumentFixture["contentKeyBundle"] = {
    contentKeyCommitment: existingBundle.contentKeyCommitment,
    contentKeyEpoch: existingBundle.contentKeyEpoch,
    documentId: input.documentId,
    linkSetManifestHash: existingBundle.linkSetManifestHash,
    predecessorBridge: existingBundle.predecessorBridge ?? null,
    sealedKeyring: existingBundle.sealedKeyring ?? null,
    signedBundle: existingBundle.signedBundle ?? null,
    targetHash: existingBundle.targetHash,
    targets: existingBundle.targets,
  };

  const nextContentKeyEpoch = includeContentKeyBundle
    ? existingBundle.contentKeyEpoch + 1
    : existingBundle.contentKeyEpoch;
  if (includeContentKeyBundle) {
    const organizationId = String(
      Reflect.get(projection.documentManifest.state, "organizationId"),
    );
    const nextTargets = existingBundle.targets.map((target) => {
      const latest = latestLevelByContainerId.get(target.containerId);
      if (!latest) return target;
      return {
        ...target,
        containerKeyEpoch: latest.containerKeyEpoch,
        containerKeyEpochId: latest.containerKeyEpochId,
        containerManifestHash: latest.containerManifestHash,
        ...contentKeyEnvelopeFixture(
          "Document",
          `document-key:${input.documentId}:${target.containerId}:${latest.containerKeyEpoch}`,
        ),
      };
    });
    const nextTargetHash = await computeDocumentContentKeyTargetHash(
      nextTargets.map((entry) => ({
        containerId: entry.containerId,
        containerKeyEpoch: entry.containerKeyEpoch,
        containerKeyEpochId: entry.containerKeyEpochId,
        containerManifestHash: entry.containerManifestHash,
      })),
    );
    const signedArtifacts = await buildSignedDocumentContentKeyBundleArtifacts({
      authorizingManifestHashes: authorizingContainerPathRefs.flatMap((path) =>
        path.map((ref) => ref.manifestHash),
      ),
      ...(nextContentKeyEpoch === existingBundle.contentKeyEpoch
        ? { contentKeyCommitment: existingBundle.contentKeyCommitment }
        : {}),
      contentKeyEpoch: nextContentKeyEpoch,
      documentId: input.documentId,
      linkSetManifestHash: projection.documentManifest.manifestHash,
      openingContainerManifestHashes: nextTargets.map(
        (entry) => entry.containerManifestHash,
      ),
      organizationId,
      signer: input.writer,
    });
    contentKeyBundle = {
      ...signedArtifacts,
      contentKeyEpoch: nextContentKeyEpoch,
      documentId: input.documentId,
      linkSetManifestHash: projection.documentManifest.manifestHash,
      targetHash: nextTargetHash,
      targets: nextTargets,
    };
  }

  const fakeCreated: CreatedDocumentFixture = {
    accessManifest: projection.documentManifest,
    bundleDigest: existingBundle.targetHash,
    contentKeyBundle,
    contentKeyEpoch: contentKeyBundle.contentKeyEpoch,
    createdAt: new Date(0).toISOString(),
    documentKekTargets: {
      documentId: input.documentId,
      documentKeyTargetHash: contentKeyBundle.targetHash,
      linkedContainerKeyEpochIds: contentKeyBundle.targets.map(
        (entry) => entry.containerKeyEpochId,
      ),
      linkedContainerManifestHashes: contentKeyBundle.targets.map(
        (entry) => entry.containerManifestHash,
      ),
      linkSetManifestHash: contentKeyBundle.linkSetManifestHash,
      targets: contentKeyBundle.targets as unknown as Record<string, unknown>[],
    },
    eventHash: projection.documentManifest.event.eventHash,
    id: input.documentId,
    manifestHash: projection.documentManifest.manifestHash,
    targetHash: contentKeyBundle.targetHash,
  };

  const firstAuth = projection.authorizingContainerPaths[0];
  const rootBundle = firstAuth?.path[0] as unknown as
    | AccessManifestBundleWire
    | undefined;
  const rootKek = firstAuth?.containerKeks[0] as unknown as
    | VerifiedContainerKekState
    | undefined;
  if (!firstAuth || !rootBundle || !rootKek) {
    throw new Error(
      `Document ${input.documentId} projection has no authorizing root container`,
    );
  }
  const { request, updateId } = await createSignedDocumentSyncRequest({
    authorizingContainerPathRefs,
    contentKeyBundle,
    created: fakeCreated,
    includeContentKeyBundle,
    owner: input.writer,
    root: { bundle: rootBundle, kekState: rootKek },
  });

  const payload =
    inlineRekeys.length > 0
      ? {
          ...request,
          containerRekeys: inlineRekeys,
          inlineRekeyCommitId: new Bun.CryptoHasher("sha256")
            .update(crypto.getRandomValues(new Uint8Array(32)))
            .digest("hex"),
        }
      : request;

  const response = await routeApp.request(
    `/documents/${input.documentId}/sync`,
    {
      body: JSON.stringify(payload),
      headers: {
        Authorization: `Bearer ${input.writer.token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );
  const body = await response.json();
  if (response.status === 400) {
    const parsed = DocumentSyncRequestSchema.safeParse(payload);
    if (!parsed.success) {
      return {
        body: { body, issues: parsed.error.issues },
        status: response.status,
        updateId,
      };
    }
  }
  return {
    body,
    status: response.status,
    updateId,
  };
}
