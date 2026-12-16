import {
  type AccessEvent,
  computeAccessEventHash,
  deriveDocumentLinkSetManifest,
} from "@tearleads/crypto";
import type { DocumentCreateRequest } from "@tearleads/validators/request";
import type {
  ContainerWriterProjectionResponse,
  DocumentCreateResponse,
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

export function getOnlyTarget(
  projection: ContainerWriterProjectionResponse,
): ReturnType<typeof deriveDocumentCreateTargets>[number] {
  const target = deriveDocumentCreateTargets(projection)[0];
  if (!target) {
    throw new Error("Expected test projection to derive a document target");
  }
  return target;
}
