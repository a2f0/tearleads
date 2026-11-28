import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import type {
  VerifiedAccessEvent,
  VerifiedContainerAccessManifest,
  VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import {
  KeyingVerificationError,
  makeVerifiedDocumentLinkSetManifest,
  verifyDocumentLinkSetManifest,
} from "@tearleads/crypto";
import type { AccessManifestBundleWireResponse } from "@tearleads/validators/response";
import { z } from "zod";
import {
  getAccessManifestBundle,
  getObjectAccessManifestBundles,
} from "../../access/read/accessManifestStore";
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
import { canonicalJsonEquals } from "../../utils/canonicalJson";
import { verifyStoredAccessEvent } from "../../utils/storedAccessEventVerification";
import {
  type StoredManifestVerificationStep,
  verifyStoredManifestGraph,
} from "../../utils/storedManifestGraph";
import { loadContainerManifestBundleByHash } from "../containers/writerProjection/accessPaths";
import { toManifestBundleResponse } from "../containers/writerProjection/records";
import { verifyStoredContainerManifest } from "../containers/writerProjection/storedManifestVerification";
import {
  type ContainerWriterProjectionContext,
  ContainerWriterProjectionError,
} from "../containers/writerProjection/types";
import {
  type AccessManifestVerificationMarkerStore,
  hasAccessManifestVerificationMarker,
  recordAccessManifestVerificationMarker,
} from "../containers/writerProjection/verificationMarkers";
import {
  loadPrincipalAuthorizationPoliciesForContainerPaths,
  PrincipalPolicyProjectionError,
} from "../principals/principalPolicyProjection";
import { loadSignerPublicKey } from "../signerPublicKey";

import { loadCitedDocumentContainerPaths } from "./storedDocumentContainerPaths";
import {
  recordStoredDocumentFloors,
  resolveStoredDocumentPreviousFloors,
} from "./storedDocumentPathLineage";

export class StoredDocumentManifestError extends Error {
  readonly status = 409;

  constructor(message: string) {
    super(`Stored document manifest failed integrity verification: ${message}`);
    this.name = "StoredDocumentManifestError";
  }
}

interface StoredDocumentManifestVerificationInput {
  readonly bundle: AccessManifestBundleWireResponse;
  readonly containerContext: ContainerWriterProjectionContext;
  /** Markers for document manifests; the container context's by default. */
  readonly documentMarkers?: AccessManifestVerificationMarkerStore | undefined;
  readonly verifiedByHash?:
    | Map<string, VerifiedDocumentLinkSetManifest>
    | undefined;
}

function integrityError(message: string): StoredDocumentManifestError {
  return new StoredDocumentManifestError(message);
}

const storedDocumentLinkSetStateSchema = projectionRecord({
  version: projectionVersion,
  documentId: projectionString,
  organizationId: projectionString,
  epoch: projectionPositiveInteger,
  previousManifestHash: projectionNullableString,
  eventHash: projectionString,
  linkedContainerIds: projectionStringArray,
});

function readStoredDocumentManifest(
  bundle: AccessManifestBundleWireResponse,
): VerifiedDocumentLinkSetManifest {
  const state = parseProjection(
    storedDocumentLinkSetStateSchema,
    bundle.state,
    "Stored document manifest state",
    integrityError,
  );
  const manifest = readProjectionAccessManifest(
    bundle.manifest,
    "Stored document manifest",
    integrityError,
  );
  return makeVerifiedDocumentLinkSetManifest({
    event: readProjectionVerifiedAccessEvent(
      bundle.event,
      "Stored document access event",
      integrityError,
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

async function loadStoredDocumentBundle(
  executor: DatabaseSession,
  manifestHash: string,
  markers: AccessManifestVerificationMarkerStore,
): Promise<AccessManifestBundleWireResponse> {
  const bundle = await getAccessManifestBundle(manifestHash, executor);
  if (bundle?.manifest.objectKind !== "document") {
    throw integrityError("document manifest dependency is missing");
  }
  markers.seed(bundle);
  return toManifestBundleResponse(bundle);
}

export function verifyStoredDocumentManifestTransition(
  input: Parameters<typeof verifyDocumentLinkSetManifest>[0],
) {
  return verifyDocumentLinkSetManifest({
    ...input,
    authorizationMembership: "referenced",
  });
}

async function loadStoredEventSigner(input: {
  readonly context: ContainerWriterProjectionContext;
  readonly manifest: VerifiedDocumentLinkSetManifest;
}): Promise<Uint8Array> {
  const event = input.manifest.event;
  return loadSignerPublicKey(
    input.context.executor,
    {
      error: () => integrityError("access event signer is inconsistent"),
      fingerprint: event.event.signerKeyFingerprint,
      userId: event.event.signerUserId,
    },
    input.context.signerByUserId,
  );
}

const targetContainerManifestHashSchema = z.object({
  containerManifestHash: projectionString,
});

function targetContainerManifestHash(
  manifest: VerifiedDocumentLinkSetManifest,
): string {
  const target = targetContainerManifestHashSchema.safeParse(
    manifest.event.body,
  );
  if (!target.success) {
    throw integrityError("signed event target manifest is missing");
  }
  return target.data.containerManifestHash;
}

async function loadDocumentHistoryForFloors(
  context: ContainerWriterProjectionContext,
  documentId: string,
): Promise<Map<string, VerifiedDocumentLinkSetManifest>> {
  const bundles = await getObjectAccessManifestBundles(
    "document",
    documentId,
    context.executor,
  );
  const parsed = new Map<string, VerifiedDocumentLinkSetManifest>();
  for (const stored of bundles.values()) {
    parsed.set(
      stored.manifestHash,
      readStoredDocumentManifest(toManifestBundleResponse(stored)),
    );
  }
  return parsed;
}

async function loadVerifiedContainerHead(
  context: ContainerWriterProjectionContext,
  manifestHash: string,
): Promise<VerifiedContainerAccessManifest> {
  const bundle = await loadContainerManifestBundleByHash(context, manifestHash);
  return verifyStoredContainerManifest({
    bundle,
    context,
    loadBundle: (hash) => loadContainerManifestBundleByHash(context, hash),
  });
}

async function loadContainerPaths(input: {
  readonly context: ContainerWriterProjectionContext;
  readonly event: VerifiedAccessEvent;
  readonly floorByContainerId?:
    | ReadonlyMap<string, VerifiedContainerAccessManifest>
    | undefined;
}): Promise<VerifiedContainerAccessManifest[][]> {
  return loadCitedDocumentContainerPaths({
    dependencyManifestHashes: input.event.event.dependencyManifestHashes,
    floorByContainerId: input.floorByContainerId,
    lineageByHash: input.context.manifestLineageByHash,
    loadManifest: (manifestHash) =>
      loadVerifiedContainerHead(input.context, manifestHash),
  }).catch((error: unknown) => {
    if (error instanceof KeyingVerificationError)
      throw integrityError(error.message);
    throw error;
  });
}

type PreparedDocumentInput = StoredDocumentManifestVerificationInput & {
  readonly verifiedByHash: Map<string, VerifiedDocumentLinkSetManifest>;
};

function documentMarkerStore(
  input: StoredDocumentManifestVerificationInput,
): AccessManifestVerificationMarkerStore {
  return input.documentMarkers ?? input.containerContext.verificationMarkers;
}

interface PreparedDocumentBundle {
  readonly parsed: VerifiedDocumentLinkSetManifest;
  readonly event: VerifiedAccessEvent;
  readonly signerPublicKey: Uint8Array;
}

async function verifyPreparedBundle(
  input: PreparedDocumentInput,
  { parsed, event, signerPublicKey }: PreparedDocumentBundle,
  previousManifest: VerifiedDocumentLinkSetManifest | null,
): Promise<VerifiedDocumentLinkSetManifest> {
  const previousFloors = await resolveStoredDocumentPreviousFloors({
    floorsByDocumentHash: input.containerContext.documentFloorsByHash,
    lineageByHash: input.containerContext.manifestLineageByHash,
    loadContainerManifest: (hash) =>
      loadVerifiedContainerHead(input.containerContext, hash),
    loadDocumentHistory: (documentId) =>
      loadDocumentHistoryForFloors(input.containerContext, documentId),
    previousManifest,
  });
  const containerPaths = await loadContainerPaths({
    context: input.containerContext,
    event,
    floorByContainerId: previousFloors,
  });
  const targetHash = targetContainerManifestHash(parsed);
  const targetContainerPath = containerPaths.find(
    (path) => path.at(-1)?.manifestHash === targetHash,
  );
  if (!targetContainerPath) {
    throw integrityError("signed target container path is missing");
  }
  const principalPolicies =
    await loadPrincipalAuthorizationPoliciesForContainerPaths(
      input.containerContext.executor,
      containerPaths,
      input.containerContext.principalPolicyAuthorizationEvidence,
    );
  const result = await verifyStoredDocumentManifestTransition({
    authorizingContainerPaths: containerPaths,
    event,
    expectedManifestHash: input.bundle.manifestHash,
    manifest: parsed.manifest,
    previousManifest,
    principalPolicies,
    targetContainerPath,
  });
  if (!result.ok) {
    throw integrityError(result.error.message);
  }
  if (!canonicalJsonEquals(result.value.state, parsed.state)) {
    throw integrityError("stored state does not match the signed transition");
  }
  input.verifiedByHash.set(input.bundle.manifestHash, result.value);
  recordStoredDocumentFloors({
    containerPaths,
    floorsByDocumentHash: input.containerContext.documentFloorsByHash,
    manifestHash: input.bundle.manifestHash,
    previousFloors,
  });
  // Every dependency was verified (or marked) first, so the marker attests
  // this manifest's whole history.
  await recordAccessManifestVerificationMarker(
    documentMarkerStore(input),
    input.bundle,
    signerPublicKey,
  );
  return result.value;
}

async function prepareBundle(
  input: PreparedDocumentInput,
): Promise<StoredManifestVerificationStep<VerifiedDocumentLinkSetManifest>> {
  const cached = input.verifiedByHash.get(input.bundle.manifestHash);
  if (cached) return { value: cached };
  const parsed = readStoredDocumentManifest(input.bundle);
  // As for containers: the signer resolves first, and a marker rebinds the
  // stored bytes and signer key of a manifest verified after its history.
  const signerPublicKey = await loadStoredEventSigner({
    context: input.containerContext,
    manifest: parsed,
  });
  if (
    await hasAccessManifestVerificationMarker(
      documentMarkerStore(input),
      input.bundle,
      signerPublicKey,
    )
  ) {
    input.verifiedByHash.set(input.bundle.manifestHash, parsed);
    return { value: parsed };
  }
  const event = await verifyStoredAccessEvent({
    stored: parsed.event,
    signerPublicKey,
    error: integrityError,
  });
  const previousHash = parsed.state.previousManifestHash;
  return {
    dependencies: previousHash ? [previousHash] : [],
    verify: (dependency) =>
      verifyPreparedBundle(
        input,
        { parsed, event, signerPublicKey },
        previousHash ? dependency(previousHash) : null,
      ),
  };
}

export async function verifyStoredDocumentManifest(
  input: StoredDocumentManifestVerificationInput,
): Promise<VerifiedDocumentLinkSetManifest> {
  try {
    const verifiedByHash = input.verifiedByHash ?? new Map();
    const cached = verifiedByHash.get(input.bundle.manifestHash);
    if (cached) return cached;
    const verified = await verifyStoredManifestGraph({
      rootHash: input.bundle.manifestHash,
      error: integrityError,
      prepare: async (hash) => {
        const bundle =
          hash === input.bundle.manifestHash
            ? input.bundle
            : await loadStoredDocumentBundle(
                input.containerContext.executor,
                hash,
                documentMarkerStore(input),
              );
        if (bundle.manifestHash !== hash)
          throw integrityError("manifest dependency hash is inconsistent");
        return prepareBundle({
          bundle,
          containerContext: input.containerContext,
          documentMarkers: input.documentMarkers,
          verifiedByHash,
        });
      },
    });
    verifiedByHash.set(input.bundle.manifestHash, verified);
    return verified;
  } catch (error) {
    if (error instanceof StoredDocumentManifestError) {
      throw error;
    }
    if (
      error instanceof ContainerWriterProjectionError ||
      error instanceof KeyingVerificationError ||
      error instanceof PrincipalPolicyProjectionError
    ) {
      throw integrityError(error.message);
    }
    throw error;
  }
}
