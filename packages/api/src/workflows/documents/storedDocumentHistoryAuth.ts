import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  computeAccessManifestHash,
  makeVerifiedDocumentLinkSetManifest,
  type VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import type { AccessManifestBundleWireResponse } from "@tearleads/validators/response";
import { getObjectAccessManifestBundles } from "../../access/read/accessManifestStore";
import {
  accessManifestCheckpoint,
  readProjectionAccessManifest,
  readProjectionVerifiedAccessEvent,
} from "../../keyingProjectionRecords";
import {
  parseProjection,
  projectionNullableString,
  projectionPositiveInteger,
  projectionRecord,
  projectionString,
  projectionStringArray,
  projectionVersion,
} from "../../keyingProjectionSchemas";
import { verifyStoredAccessEvent } from "../../utils/storedAccessEventVerification";
import { toManifestBundleResponse } from "../containers/writerProjection/records";
import type { ContainerWriterProjectionContext } from "../containers/writerProjection/types";
import {
  type AccessManifestVerificationMarkerStore,
  hasAccessManifestVerificationMarker,
} from "../containers/writerProjection/verificationMarkers";
import { loadSignerPublicKey } from "../signerPublicKey";

const storedDocumentLinkSetStateSchema = projectionRecord({
  version: projectionVersion,
  documentId: projectionString,
  organizationId: projectionString,
  epoch: projectionPositiveInteger,
  previousManifestHash: projectionNullableString,
  eventHash: projectionString,
  linkedContainerIds: projectionStringArray,
});

export function readStoredDocumentManifest(
  bundle: AccessManifestBundleWireResponse,
  error: (message: string) => Error,
): VerifiedDocumentLinkSetManifest {
  const state = parseProjection(
    storedDocumentLinkSetStateSchema,
    bundle.state,
    "Stored document manifest state",
    error,
  );
  const manifest = readProjectionAccessManifest(
    bundle.manifest,
    "Stored document manifest",
    error,
  );
  return makeVerifiedDocumentLinkSetManifest({
    event: readProjectionVerifiedAccessEvent(
      bundle.event,
      "Stored document access event",
      error,
    ),
    manifest,
    manifestHash: bundle.manifestHash,
    state,
    checkpoint: accessManifestCheckpoint({
      manifest,
      manifestHash: bundle.manifestHash,
    }),
  });
}

export async function loadStoredDocumentEventSigner(input: {
  readonly context: ContainerWriterProjectionContext;
  readonly error: (message: string) => Error;
  readonly manifest: VerifiedDocumentLinkSetManifest;
}): Promise<Uint8Array> {
  const event = input.manifest.event;
  return loadSignerPublicKey(
    input.context.executor,
    {
      error: () => input.error("access event signer is inconsistent"),
      artifact: { deviceName: event.event.signerDeviceId, stored: true },
      fingerprint: event.event.signerKeyFingerprint,
      userId: event.event.signerUserId,
    },
    input.context.signerByUserId,
  );
}

export async function loadStoredDocumentHistoryForFloors(input: {
  readonly documentId: string;
  readonly executor: DatabaseSession;
  readonly markers: AccessManifestVerificationMarkerStore;
}): Promise<Map<string, AccessManifestBundleWireResponse>> {
  const bundles = await getObjectAccessManifestBundles(
    "document",
    input.documentId,
    input.executor,
  );
  const responses = new Map<string, AccessManifestBundleWireResponse>();
  for (const stored of bundles.values()) {
    input.markers.seed(stored);
    responses.set(stored.manifestHash, toManifestBundleResponse(stored));
  }
  return responses;
}

export async function authenticateStoredDocumentHistoryBundle(input: {
  readonly bundle: AccessManifestBundleWireResponse;
  readonly context: ContainerWriterProjectionContext;
  readonly error: (message: string) => Error;
  readonly markers: AccessManifestVerificationMarkerStore;
  readonly verifiedByHash: ReadonlyMap<string, VerifiedDocumentLinkSetManifest>;
}): Promise<VerifiedDocumentLinkSetManifest> {
  const cached = input.verifiedByHash.get(input.bundle.manifestHash);
  if (cached) return cached;
  const parsed = readStoredDocumentManifest(input.bundle, input.error);
  const signerPublicKey = await loadStoredDocumentEventSigner({
    context: input.context,
    error: input.error,
    manifest: parsed,
  });
  if (
    await hasAccessManifestVerificationMarker(
      input.markers,
      input.bundle,
      signerPublicKey,
    )
  ) {
    return parsed;
  }
  if (
    (await computeAccessManifestHash(parsed.manifest)) !==
    input.bundle.manifestHash
  ) {
    throw input.error("stored document history manifest hash is inconsistent");
  }
  const event = await verifyStoredAccessEvent({
    stored: parsed.event,
    signerPublicKey,
    error: input.error,
  });
  if (
    parsed.manifest.eventHash !== event.eventHash ||
    parsed.state.eventHash !== event.eventHash ||
    parsed.state.previousManifestHash !== parsed.manifest.previousManifestHash
  ) {
    throw input.error("stored document history event binding is inconsistent");
  }
  return parsed;
}
