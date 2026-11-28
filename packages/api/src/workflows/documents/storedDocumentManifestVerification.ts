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
import { getAccessManifestBundle } from "../../access/read/accessManifestStore";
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

async function resolvePreviousFloorByContainerId(input: {
  readonly context: ContainerWriterProjectionContext;
  readonly floorsByDocumentHash: Map<
    string,
    Map<string, VerifiedContainerAccessManifest>
  >;
  readonly previousManifest: VerifiedDocumentLinkSetManifest | null;
}): Promise<Map<string, VerifiedContainerAccessManifest>> {
  const previous = input.previousManifest;
  if (!previous) return new Map();
  const cached = input.floorsByDocumentHash.get(previous.manifestHash);
  if (cached) return cached;
  // When the predecessor hit a verification marker, seed the floor map from
  // its signed citations once; transitive transitions maintain it in O(1).
  const seeded = new Map<string, VerifiedContainerAccessManifest>();
  for (const hash of previous.event.event.dependencyManifestHashes) {
    const bundle = await loadContainerManifestBundleByHash(input.context, hash);
    const verified = await verifyStoredContainerManifest({
      bundle,
      context: input.context,
      loadBundle: (dependencyHash) =>
        loadContainerManifestBundleByHash(input.context, dependencyHash),
    });
    seeded.set(verified.state.containerId, verified);
  }
  input.floorsByDocumentHash.set(previous.manifestHash, seeded);
  return seeded;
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
    loadManifest: async (manifestHash) => {
      const bundle = await loadContainerManifestBundleByHash(
        input.context,
        manifestHash,
      );
      return verifyStoredContainerManifest({
        bundle,
        context: input.context,
        loadBundle: (hash) =>
          loadContainerManifestBundleByHash(input.context, hash),
      });
    },
  }).catch((error: unknown) => {
    if (error instanceof KeyingVerificationError)
      throw integrityError(error.message);
    throw error;
  });
}

type PreparedDocumentInput = StoredDocumentManifestVerificationInput & {
  readonly floorsByDocumentHash: Map<
    string,
    Map<string, VerifiedContainerAccessManifest>
  >;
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
  const previousFloors = await resolvePreviousFloorByContainerId({
    context: input.containerContext,
    floorsByDocumentHash: input.floorsByDocumentHash,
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
  const nextFloors = new Map(previousFloors);
  for (const path of containerPaths) {
    for (const head of path) {
      nextFloors.set(head.state.containerId, head);
    }
  }
  input.floorsByDocumentHash.set(input.bundle.manifestHash, nextFloors);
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
    const floorsByDocumentHash = new Map<
      string,
      Map<string, VerifiedContainerAccessManifest>
    >();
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
          floorsByDocumentHash,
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
