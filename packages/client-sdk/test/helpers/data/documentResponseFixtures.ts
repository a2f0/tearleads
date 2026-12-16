import {
  type AccessEvent,
  computeAccessEventHash,
  computeAccessManifestHash,
  deriveDocumentLinkSetManifest,
} from "@tearleads/crypto";
import type {
  DocumentCreateRequest,
  DocumentLinkSetMutationRequest,
} from "@tearleads/validators/request";
import type {
  ContainerWriterProjectionResponse,
  DocumentContentKeyBundleResponse,
  DocumentCreateResponse,
  DocumentLinkSetMutationResponse,
} from "@tearleads/validators/response";
import { deriveDocumentCreateTargets } from "../../../src/data/documents/shared/projection";
import { targetEnvelopeReference } from "../../../src/data/documents/shared/readers";
import type { AcknowledgedDocumentMutation } from "../../../src/data/documents/shared/responses";
import type { DocumentCreatePlan } from "../../../src/data/documents/shared/types";
import { placeholderSignedDocumentContentKeyBundle } from "./signedContentKeyBundleFixture";

/**
 * A create or link-set acknowledgement together with the material a client
 * rebuilds from its plan, so fixtures can serve the response and seed the
 * projections that follow it.
 */
export type DocumentCreateFixture = DocumentCreateResponse &
  AcknowledgedDocumentMutation;
export type DocumentLinkSetFixture = DocumentLinkSetMutationResponse &
  AcknowledgedDocumentMutation;

/**
 * Fixture acknowledgements name no real bundle digest, so their authored
 * bundles are not cached; tests of that seeding compute the digest.
 */
const UNMATCHED_BUNDLE_DIGEST = "b".repeat(64);

/** Stands for the commitment of a fixture's placeholder content key. */
export const FIXTURE_CONTENT_KEY_COMMITMENT = "c".repeat(64);

export function createResponse(
  plan: DocumentCreatePlan,
): DocumentCreateFixture {
  return {
    bundleDigest: UNMATCHED_BUNDLE_DIGEST,
    id: plan.documentId,
    createdAt: "2026-04-27T00:00:00.000Z",
    contentKeyEpoch: plan.request.contentKeyBundle.contentKeyEpoch,
    eventHash: plan.eventHash,
    manifestHash: plan.manifestHash,
    targetHash: plan.targetHash,
    accessManifest: {
      event: {
        event: plan.event as unknown as Record<string, unknown>,
        body: plan.body as unknown as Record<string, unknown>,
        eventHash: plan.eventHash,
      },
      manifest: plan.manifest as unknown as Record<string, unknown>,
      manifestHash: plan.manifestHash,
      state: plan.state as unknown as Record<string, unknown>,
    },
    contentKeyBundle: {
      documentId: plan.documentId,
      contentKeyCommitment: plan.request.contentKeyBundle.contentKeyCommitment,
      contentKeyEpoch: plan.request.contentKeyBundle.contentKeyEpoch,
      linkSetManifestHash: plan.request.contentKeyBundle.linkSetManifestHash,
      predecessorBridge: plan.contentKeyArtifacts.predecessorBridge,
      sealedKeyring: plan.contentKeyArtifacts.sealedKeyring,
      signedBundle: {
        ...plan.contentKeyArtifacts.signedBundle,
        authorizingManifestHashes: [
          ...plan.contentKeyArtifacts.signedBundle.authorizingManifestHashes,
        ],
        openingContainerManifestHashes: [
          ...plan.contentKeyArtifacts.signedBundle
            .openingContainerManifestHashes,
        ],
      },
      targetHash: plan.request.contentKeyBundle.targetHash,
      targets: plan.request.contentKeyBundle.targets,
    },
    documentKekTargets: {
      documentId: plan.documentId,
      linkSetManifestHash: plan.manifestHash,
      linkedContainerManifestHashes: plan.targets.map(
        (target) => target.containerManifestHash,
      ),
      linkedContainerKeyEpochIds: plan.targets.map(
        (target) => target.containerKeyEpochId,
      ),
      targets: plan.targets.map((target) => ({
        ...target,
      })),
      documentKeyTargetHash: plan.targetHash,
    },
  };
}

export async function createResponseFromRequest(
  request: DocumentCreateRequest,
): Promise<DocumentCreateFixture> {
  const body = request.body as Record<string, unknown>;
  const event = request.event as unknown as AccessEvent;
  const documentId = event.objectId;
  const eventHash = await computeAccessEventHash(event);
  const linkedContainerId = String(Reflect.get(body, "containerId"));
  const targets = request.contentKeyBundle.targets.map(targetEnvelopeReference);
  // The request carries only the hash; derive the initial manifest as the
  // API does.
  const state = {
    version: 1 as const,
    documentId,
    organizationId: event.organizationId,
    epoch: 1,
    previousManifestHash: null,
    eventHash,
    linkedContainerIds: [linkedContainerId],
  };
  const manifest = { ...(await deriveDocumentLinkSetManifest(state)) };

  return {
    bundleDigest: UNMATCHED_BUNDLE_DIGEST,
    id: documentId,
    createdAt: "2026-04-27T00:00:00.000Z",
    contentKeyEpoch: request.contentKeyBundle.contentKeyEpoch,
    eventHash,
    manifestHash: request.expectedManifestHash,
    targetHash: request.contentKeyBundle.targetHash,
    accessManifest: {
      event: {
        event: request.event,
        body,
        eventHash,
      },
      manifest,
      manifestHash: request.expectedManifestHash,
      state,
    },
    contentKeyBundle: {
      documentId,
      contentKeyCommitment: request.contentKeyBundle.contentKeyCommitment,
      contentKeyEpoch: request.contentKeyBundle.contentKeyEpoch,
      linkSetManifestHash: request.contentKeyBundle.linkSetManifestHash,
      predecessorBridge: request.contentKeyBundle.predecessorBridge ?? null,
      sealedKeyring: request.contentKeyBundle.sealedKeyring ?? null,
      signedBundle:
        request.contentKeyBundle.signedBundle ??
        placeholderSignedDocumentContentKeyBundle({
          contentKeyCommitment: request.contentKeyBundle.contentKeyCommitment,
          contentKeyEpoch: request.contentKeyBundle.contentKeyEpoch,
          documentId,
          linkSetManifestHash: request.contentKeyBundle.linkSetManifestHash,
          openingContainerManifestHashes: targets.map(
            (target) => target.containerManifestHash,
          ),
          organizationId: event.organizationId,
        }),
      targetHash: request.contentKeyBundle.targetHash,
      targets: request.contentKeyBundle.targets,
    },
    documentKekTargets: {
      documentId,
      linkSetManifestHash: request.expectedManifestHash,
      linkedContainerManifestHashes: targets.map(
        (target) => target.containerManifestHash,
      ),
      linkedContainerKeyEpochIds: targets.map(
        (target) => target.containerKeyEpochId,
      ),
      targets: targets.map((target) => ({ ...target })),
      documentKeyTargetHash: request.contentKeyBundle.targetHash,
    },
  };
}

export async function createLinkSetResponseFromRequest(
  documentId: string,
  request: DocumentLinkSetMutationRequest,
  previousContentKeyBundle?: DocumentContentKeyBundleResponse,
): Promise<DocumentLinkSetFixture> {
  const body = request.body as Record<string, unknown>;
  const event = request.event as unknown as AccessEvent;
  const eventHash = await computeAccessEventHash(event);
  // The server no longer receives the previous manifest bundle; the new
  // link-set is exactly the content-key target set, and the prior head hash is
  // carried by the signed event.
  const linkedContainerIds = [
    ...new Set(
      request.contentKeyBundle.targets.map((target) => target.containerId),
    ),
  ].sort();
  const targets = request.contentKeyBundle.targets.map(targetEnvelopeReference);
  // The request carries only the manifest hash, as the server receives it;
  // the server derives the manifest, so this fixture does too.
  const { manifest, state } = await derivedLinkSetManifest({
    documentId,
    event,
    eventHash,
    expectedManifestHash: request.expectedManifestHash,
    linkedContainerIds,
  });
  const carriedFromPrevious =
    request.contentKeyBundle.signedBundle === undefined &&
    previousContentKeyBundle !== undefined &&
    previousContentKeyBundle.contentKeyEpoch ===
      request.contentKeyBundle.contentKeyEpoch
      ? previousContentKeyBundle
      : undefined;

  return {
    bundleDigest: UNMATCHED_BUNDLE_DIGEST,
    id: documentId,
    contentKeyEpoch: request.contentKeyBundle.contentKeyEpoch,
    eventHash,
    manifestHash: request.expectedManifestHash,
    targetHash: request.contentKeyBundle.targetHash,
    accessManifest: {
      event: {
        event: request.event,
        body,
        eventHash,
      },
      manifest,
      manifestHash: request.expectedManifestHash,
      state,
    },
    contentKeyBundle: {
      documentId,
      contentKeyCommitment: request.contentKeyBundle.contentKeyCommitment,
      contentKeyEpoch: request.contentKeyBundle.contentKeyEpoch,
      linkSetManifestHash: request.contentKeyBundle.linkSetManifestHash,
      predecessorBridge:
        request.contentKeyBundle.predecessorBridge ??
        carriedFromPrevious?.predecessorBridge ??
        null,
      sealedKeyring:
        request.contentKeyBundle.sealedKeyring ??
        carriedFromPrevious?.sealedKeyring ??
        null,
      signedBundle:
        request.contentKeyBundle.signedBundle ??
        carriedFromPrevious?.signedBundle ??
        placeholderSignedDocumentContentKeyBundle({
          contentKeyCommitment: request.contentKeyBundle.contentKeyCommitment,
          contentKeyEpoch: request.contentKeyBundle.contentKeyEpoch,
          documentId,
          linkSetManifestHash: request.contentKeyBundle.linkSetManifestHash,
          openingContainerManifestHashes: targets.map(
            (target) => target.containerManifestHash,
          ),
          organizationId: event.organizationId,
        }),
      targetHash: request.contentKeyBundle.targetHash,
      targets: request.contentKeyBundle.targets,
    },
    documentKekTargets: {
      documentId,
      linkSetManifestHash: request.expectedManifestHash,
      linkedContainerManifestHashes: targets.map(
        (target) => target.containerManifestHash,
      ),
      linkedContainerKeyEpochIds: targets.map(
        (target) => target.containerKeyEpochId,
      ),
      targets: targets.map((target) => ({ ...target })),
      documentKeyTargetHash: request.contentKeyBundle.targetHash,
    },
  };
}

export function getOnlyTarget(
  projection: ContainerWriterProjectionResponse,
): ReturnType<typeof deriveDocumentCreateTargets>[number] {
  const target = deriveDocumentCreateTargets(projection)[0];
  if (!target) {
    throw new Error("Expected test projection to derive a document target");
  }
  return target;
}

/**
 * The link-set manifest a request commits to by hash. The fixture does not
 * track the document's epoch, so it takes the epoch whose derived manifest
 * has the requested hash (the next head's epoch is small in every test).
 */
async function derivedLinkSetManifest(input: {
  readonly documentId: string;
  readonly event: AccessEvent;
  readonly eventHash: string;
  readonly expectedManifestHash: string;
  readonly linkedContainerIds: readonly string[];
}) {
  const stateAt = (epoch: number) => ({
    version: 1 as const,
    documentId: input.documentId,
    organizationId: input.event.organizationId,
    epoch,
    previousManifestHash: input.event.previousManifestHash,
    eventHash: input.eventHash,
    linkedContainerIds: [...input.linkedContainerIds],
  });
  for (let epoch = 1; epoch <= 64; epoch += 1) {
    const manifest = await deriveDocumentLinkSetManifest(stateAt(epoch));
    if (
      (await computeAccessManifestHash(manifest)) === input.expectedManifestHash
    )
      return { manifest: { ...manifest }, state: stateAt(epoch) };
  }
  throw new Error("Link-set fixture: no epoch derives the requested hash");
}
