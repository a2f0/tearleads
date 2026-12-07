import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { hexToBytes } from "../../primitives/hex";
import { encodeArtifactJson } from "../core/artifactJson";
import { computeKeyingDomainHash } from "../core/canonical";
import type { KeyingCanonicalPayload } from "../core/canonicalJsonTypes";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { throwCoreRefusal } from "../core/coreRefusal";
import { normalizeAccessObjectKind, runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import { normalizeReferencedUserDeviceHeads } from "../userDeviceState/userDeviceHead";
import type { ReferencedUserDeviceHead } from "../userDeviceState/userDeviceStateTypes";
import {
  checkpointPathLinks,
  localCheckpointIfItCrosses,
  MAX_CHECKPOINT_PATH_PART,
} from "./accessManifestCheckpointPath";
import type {
  AccessManifest,
  VerifiedAccessManifest,
} from "./accessManifestTypes";
import { makeVerifiedAccessManifest } from "./accessManifestTypes";
import type { VerifyAccessManifestInput } from "./accessManifestVerificationTypes";
import {
  type AccessManifestSourceInit,
  citedText,
  encodeIfItFits,
  fitTogether,
  hashHex,
  listArtifactBound,
  principalHeadFromValue,
  refusalOf,
  required,
} from "./accessWire";
import {
  accessManifestCheckpointFromManifest,
  verifyAccessManifestLocalCheckpoint,
} from "./checkpoints";
import { normalizeReferencedPrincipalHeads } from "./referencedPrincipalHead";

type ManifestOutcome = ReturnType<
  (typeof containerKeyingClient)["readAccessManifest"]
>["outcome"];
type ManifestValue = NonNullable<
  Extract<ManifestOutcome, { case: "value" }>["value"]["manifest"]
>;

/** A manifest as the core normalized it, and its hash. */
interface ReadManifest {
  readonly manifest: AccessManifest;
  readonly manifestHash: string;
}

/** Asks the core about a manifest that crosses as `source`. */
type AskCore = (source: AccessManifestSourceInit) => ManifestOutcome;

const MANIFEST_BOUND = listArtifactBound("access manifest");
const NO_HEADS = { json: "[]", notes: [] };

function manifestFromValue(
  value: ManifestValue,
  referencedUserDeviceHeads: ReferencedUserDeviceHead[],
): AccessManifest {
  return {
    version: 1,
    objectKind: normalizeAccessObjectKind(value.objectKind, "access manifest"),
    objectId: value.objectId,
    organizationId: value.organizationId,
    epoch: value.epoch,
    previousManifestHash: value.previousManifestHash ?? null,
    eventHash: value.eventHash,
    structuralHash: value.structuralHash,
    grantRoot: value.grantRoot,
    referencedPrincipalHeads: value.referencedPrincipalHeads.map(
      principalHeadFromValue,
    ),
    referencedUserDeviceHeads,
    keyTargetHash: value.keyTargetHash,
  };
}

function answered(outcome: ManifestOutcome) {
  return outcome.case === "value"
    ? outcome.value
    : throwCoreRefusal(outcome.value);
}

/** The lists of heads of a manifest that is an object holding both. */
function headLists(manifest: unknown): {
  readonly principal: readonly unknown[];
  readonly userDevice: readonly unknown[];
} | null {
  if (!isPlainObject(manifest)) return null;
  const {
    referencedPrincipalHeads: principal,
    referencedUserDeviceHeads: userDevice,
  } = manifest;
  return Array.isArray(principal) && Array.isArray(userDevice)
    ? { principal, userDevice }
    : null;
}

/**
 * Whether an object has a property a copy of its enumerable ones would lose:
 * the core refuses such a manifest by that property's name.
 */
function hasHiddenKeys(value: object): boolean {
  return (
    Object.getOwnPropertyNames(value).length !== Object.keys(value).length ||
    Object.getOwnPropertySymbols(value).length > 0
  );
}

/**
 * A manifest's user device heads as `normalizeReferencedUserDeviceHeads`
 * answers for them. The user device verifier owns those heads and is not in
 * `@tearleads/core` yet, so its answer crosses with the manifest: the heads
 * it normalized, or the refusal it threw, which the core gives where its
 * manifest verifier reads them.
 */
function userDeviceHeadsOf(userDevice: readonly unknown[] | undefined): {
  readonly normalized: ReferencedUserDeviceHead[];
  readonly refusal?: ReturnType<typeof refusalOf>;
} {
  try {
    return { normalized: normalizeReferencedUserDeviceHeads(userDevice ?? []) };
  } catch (error) {
    return { normalized: [], refusal: refusalOf(error) };
  }
}

/**
 * Reads a manifest that crosses whole: one call into the core. Null for one
 * too long to.
 */
function readWhole(manifest: unknown, ask: AskCore): ReadManifest | null {
  const artifact = encodeIfItFits(manifest);
  if (!artifact) return null;
  const lists = headLists(manifest);
  const { normalized, refusal } = userDeviceHeadsOf(lists?.userDevice);
  const heads = refusal || !lists ? NO_HEADS : encodeIfItFits(normalized);
  // Normalized heads that do not fit beside the manifest cross apart.
  if (!heads || (heads !== NO_HEADS && !fitTogether(artifact, heads))) {
    return null;
  }
  const value = answered(
    ask({
      manifest: artifact,
      userDeviceHeadsSource: refusal
        ? { case: "userDeviceHeadsRefusal", value: refusal }
        : { case: "userDeviceHeads", value: heads },
    }),
  );
  return {
    manifest: manifestFromValue(required(value.manifest), normalized),
    manifestHash: hashHex(value.manifestHash),
  };
}

/**
 * Reads a manifest too long to cross whole. It crosses without its two lists
 * of heads; the principal heads cross in parts of their own; and the hash of
 * the whole normalized manifest is computed in pieces, as every canonical
 * hash of a long value is, from what the core normalized. The core then
 * answers `ask` for the fields that crossed and that hash.
 *
 * A manifest with several faults may be refused for another of them than
 * the one a manifest that crosses whole is refused for: its own fields are
 * read before its heads.
 */
async function readInParts(
  manifest: unknown,
  ask: AskCore,
): Promise<ReadManifest> {
  const lists = headLists(manifest);
  if (!lists || !isPlainObject(manifest) || hasHiddenKeys(manifest)) {
    // Not a manifest whose heads can cross apart: refused as too long.
    return MANIFEST_BOUND.refuseOversize();
  }
  // Read and written once: both calls are about the same fields.
  const crossing = encodeArtifactJson(
    {
      ...manifest,
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads: [],
    },
    MANIFEST_BOUND,
  );
  const source = (
    detachedManifestHash?: Uint8Array,
  ): AccessManifestSourceInit => ({
    manifest: crossing,
    userDeviceHeadsSource: { case: "userDeviceHeads", value: NO_HEADS },
    detachedManifestHash,
  });
  const { outcome } = containerKeyingClient.readAccessManifest({
    source: source(),
  });
  const fields = required(answered(outcome).manifest);
  const referencedPrincipalHeads = normalizeReferencedPrincipalHeads(
    lists.principal,
  );
  const normalized: AccessManifest = {
    ...manifestFromValue(
      fields,
      normalizeReferencedUserDeviceHeads(lists.userDevice),
    ),
    referencedPrincipalHeads,
  };
  const payload: KeyingCanonicalPayload<AccessManifest> = normalized;
  const manifestHash = await computeKeyingDomainHash(
    "tearleads.keying.access-manifest",
    payload,
  );
  answered(ask(source(hexToBytes(manifestHash))));
  return { manifest: normalized, manifestHash };
}

/**
 * The manifest `manifest` holds, normalized, and its hash, once the core has
 * answered `ask` for it.
 */
export async function readAccessManifest(
  manifest: unknown,
  ask: AskCore,
): Promise<ReadManifest> {
  return readWhole(manifest, ask) ?? readInParts(manifest, ask);
}

/**
 * The hash of an access manifest: the manifest is normalized and hashed by
 * `@tearleads/core`, in one call.
 */
export async function computeAccessManifestHash(
  manifest: AccessManifest,
): Promise<string> {
  const read = await readAccessManifest(
    manifest,
    (source) => containerKeyingClient.readAccessManifest({ source }).outcome,
  );
  return read.manifestHash;
}

/**
 * Holds a manifest to its expected hash, to the verified event it follows,
 * and to the local checkpoint, as `@tearleads/core` decides it in one call.
 * A checkpoint path too long for that call is checked after it, in parts.
 */
export async function verifyAccessManifest({
  checkpointPredecessors,
  event,
  expectedManifestHash,
  expectedObject,
  expectedPreviousManifestHash,
  localCheckpoint,
  manifest,
}: VerifyAccessManifestInput): Promise<
  KeyingVerificationResult<VerifiedAccessManifest>
> {
  return runVerifier(async () => {
    const predecessors = checkpointPathLinks(checkpointPredecessors);
    // A checkpoint or path too long for the call is checked after it, where
    // the TypeScript checked it: last.
    const local = localCheckpointIfItCrosses(localCheckpoint);
    const inOneCall =
      local !== null && predecessors.length <= MAX_CHECKPOINT_PATH_PART;
    const read = await readAccessManifest(
      manifest,
      (source) =>
        containerKeyingClient.verifyAccessManifest({
          source,
          expectedManifestHash: citedText(expectedManifestHash),
          event: {
            eventHash: citedText(event?.eventHash),
            objectKind: citedText(event?.event?.objectKind),
            objectId: citedText(event?.event?.objectId),
            organizationId: citedText(event?.event?.organizationId),
            previousManifestHash: citedText(event?.event?.previousManifestHash),
          },
          ...(expectedObject && {
            expectedObject: {
              objectKind: citedText(expectedObject.objectKind),
              objectId: citedText(expectedObject.objectId),
            },
          }),
          ...(expectedPreviousManifestHash !== undefined && {
            expectedPreviousManifestHash: citedText(
              expectedPreviousManifestHash,
            ),
          }),
          ...(inOneCall && {
            checkpoint: { localCheckpoint: local, predecessors },
          }),
        }).outcome,
    );
    const checkpoint = accessManifestCheckpointFromManifest(read);
    if (!inOneCall) {
      verifyAccessManifestLocalCheckpoint({
        current: {
          ...checkpoint,
          previousManifestHash: read.manifest.previousManifestHash,
        },
        localCheckpoint,
        checkpointPredecessors,
      });
    }
    return makeVerifiedAccessManifest({
      manifest: read.manifest,
      manifestHash: read.manifestHash,
      event,
      checkpoint,
    });
  });
}
