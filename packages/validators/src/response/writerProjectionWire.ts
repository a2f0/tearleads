import {
  type AccessManifestBundleWireResponse,
  completeServedAccessManifestBundle,
  type ServedAccessManifestBundleWireResponse,
  toServedAccessManifestBundle,
} from "../util";
import {
  type ContainerKekResponse,
  type ContainerKekWireLevel,
  type ContainerKeyingPathResponse,
  type ContainerKeyingPathWireResponse,
  type ContainerWriterProjectionResponse,
  type ContainerWriterProjectionWireResponse,
  ContainerWriterProjectionWireResponseSchema,
  isCitedContainerKekLevel,
} from "./container";
import {
  type DocumentWriterProjectionResponse,
  type DocumentWriterProjectionWireResponse,
  DocumentWriterProjectionWireResponseSchema,
} from "./documentMutation";
import {
  decodeProjectionPolicyEvidence,
  encodeProjectionPolicyEvidence,
  type HeldDirectoryPayloads,
} from "./policyEvidenceWire";
import {
  acceptDecodedProjection,
  collectUsedDirectories,
  deriveDecodedProjection,
  type HeldDirectoryUsed,
  type HeldKekLevelUsed,
  heldBundlesUsedBy,
  heldDirectoriesUsedBy,
  heldKekLevelsUsedBy,
  isRejectedDecodedProjection,
  rejectDecodedProjection,
  withHeldCitations,
} from "./writerProjectionHeldCitations";

export {
  acceptDecodedProjection,
  deriveDecodedProjection,
  type HeldDirectoryUsed,
  type HeldKekLevelUsed,
  heldBundlesUsedBy,
  heldDirectoriesUsedBy,
  heldKekLevelsUsedBy,
  isRejectedDecodedProjection,
  rejectDecodedProjection,
};

type Bundle = AccessManifestBundleWireResponse;
type ServedBundle = ServedAccessManifestBundleWireResponse;
type HeldLevels = ReadonlyMap<string, ContainerKekWireLevel>;

/**
 * Collects each distinct manifest once. Every slot a server fills for one
 * hash comes from the same stored row, and the client verifies the bundle it
 * receives wherever that hash is cited, so the first occurrence stands. A
 * hash the request declared known is cited but not served. A served bundle's
 * state leaves out what its own signed bytes name; decoding fills it back.
 */
export function bundleCitations(known: ReadonlySet<string>) {
  const byHash = new Map<string, ServedBundle>();
  const omitted = new Set<string>();
  return {
    cite(bundle: Bundle): string {
      const hash = bundle.manifestHash;
      if (known.has(hash)) omitted.add(hash);
      else if (!byHash.has(hash))
        byHash.set(hash, toServedAccessManifestBundle(bundle));
      return hash;
    },
    // fromEntries defines own data properties, even for a "__proto__" key.
    bundles: (): Record<string, ServedBundle> => Object.fromEntries(byHash),
    omitted: (): string[] => [...omitted],
  };
}

/** A KEK level's wire form: its manifest history cited by hash. */
export function containerKekWireLevel(
  kek: ContainerKekResponse,
): ContainerKekWireLevel {
  return {
    ...kek,
    containerManifestHistory: kek.containerManifestHistory.map(
      (bundle) => bundle.manifestHash,
    ),
  };
}

/**
 * The digest a request declared for a KEK level it holds, or null when the
 * level travels in full. The caller derives it from the level's own served
 * bytes, so a level is omitted only when the held copy is exactly these.
 */
export type HeldKekLevelDigest = (kek: ContainerKekResponse) => string | null;

export function encodeKeyingPath(
  path: ContainerKeyingPathResponse,
  cite: (bundle: Bundle) => string,
  heldLevel: HeldKekLevelDigest,
): ContainerKeyingPathWireResponse {
  return {
    ...path,
    path: path.path.map(cite),
    containerKeks: path.containerKeks.map((kek) => {
      const level = {
        ...kek,
        containerManifestHistory: kek.containerManifestHistory.map(cite),
      };
      const levelDigest = heldLevel(kek);
      return levelDigest === null
        ? level
        : {
            levelDigest,
            containerManifestHistory: level.containerManifestHistory,
          };
    }),
  };
}

export const noHeldLevels: HeldKekLevelDigest = () => null;

/**
 * Call only after authorization and stored-evidence verification. `known`
 * holds the request's manifest hints; only hashes this projection cites are
 * omitted. `heldLevel` names each KEK level the request holds exactly, and
 * `heldDirectories` the organization states whose directory payloads it
 * holds.
 */
export function encodeContainerWriterProjection(
  projection: ContainerWriterProjectionResponse,
  known: ReadonlySet<string> = new Set(),
  heldLevel: HeldKekLevelDigest = noHeldLevels,
  heldDirectories: ReadonlySet<string> = new Set(),
): ContainerWriterProjectionWireResponse {
  const citations = bundleCitations(known);
  const encoded = encodeKeyingPath(projection, citations.cite, heldLevel);
  return {
    ...projection,
    ...encoded,
    policyEvidence: encodeProjectionPolicyEvidence(
      projection.policyEvidence,
      heldDirectories,
    ),
    bundles: citations.bundles(),
    omittedBundles: citations.omitted(),
  };
}

/** See {@link encodeContainerWriterProjection}. */
export function encodeDocumentWriterProjection(
  projection: DocumentWriterProjectionResponse,
  known: ReadonlySet<string> = new Set(),
  heldLevel: HeldKekLevelDigest = noHeldLevels,
  heldDirectories: ReadonlySet<string> = new Set(),
): DocumentWriterProjectionWireResponse {
  const { cite, bundles, omitted } = bundleCitations(known);
  const authorizingContainerPaths = projection.authorizingContainerPaths.map(
    (path) => encodeKeyingPath(path, cite, heldLevel),
  );
  return {
    ...projection,
    policyEvidence: encodeProjectionPolicyEvidence(
      projection.policyEvidence,
      heldDirectories,
    ),
    authorizingContainerPaths,
    documentContainerManifestHistory:
      projection.documentContainerManifestHistory.map(cite),
    documentManifest: cite(projection.documentManifest),
    documentManifestContainerPaths:
      projection.documentManifestContainerPaths.map((path) => path.map(cite)),
    documentManifestHistory: projection.documentManifestHistory.map(cite),
    bundles: bundles(),
    omittedBundles: omitted(),
  };
}

/**
 * Served bundles plus the exact held bytes for each omitted hash. An omission
 * the caller cannot fill from `held` (which carries only what its request
 * cited) makes the response unusable. Each bundle's state gets back the
 * fields its own signed bytes name. Each cited position receives its own
 * copy, as when every slot carried its own JSON.
 */
export function bundleResolver(
  bundles: Record<string, ServedBundle>,
  omittedBundles: readonly string[],
  held: ReadonlyMap<string, ServedBundle>,
): ((hash: string) => Bundle) | null {
  const byHash = new Map(
    Object.entries(bundles).map(
      ([hash, bundle]) =>
        [hash, completeServedAccessManifestBundle(bundle)] as const,
    ),
  );
  for (const hash of omittedBundles) {
    const bundle = held.get(hash);
    if (bundle?.manifestHash !== hash) return null;
    byHash.set(hash, completeServedAccessManifestBundle(bundle));
  }
  return (hash: string): Bundle => {
    const bundle = byHash.get(hash);
    if (!bundle) {
      throw new Error(`manifest ${hash} is cited without a bundle`);
    }
    return structuredClone(bundle);
  };
}

/**
 * Each cited KEK level becomes its own copy of the exact held level this
 * request declared under that digest, paired with the stub's manifest
 * citations (which are resolved and verified against `bundles`/`omittedBundles`).
 * A digest the request did not cite makes the path unusable: the caller
 * refetches in full.
 */
function fillKekLevels(
  path: ContainerKeyingPathWireResponse,
  heldLevels: HeldLevels,
  usedLevels: Map<string, ContainerKekWireLevel>,
): ContainerKekWireLevel[] | null {
  const levels: ContainerKekWireLevel[] = [];
  for (const kek of path.containerKeks) {
    if (!isCitedContainerKekLevel(kek)) {
      levels.push(kek);
      continue;
    }
    const held = heldLevels.get(kek.levelDigest);
    if (!held) return null;
    usedLevels.set(kek.levelDigest, held);
    levels.push({
      ...structuredClone(held),
      containerManifestHistory: [...kek.containerManifestHistory],
    });
  }
  return levels;
}

export function decodeKeyingPath(
  path: ContainerKeyingPathWireResponse,
  resolve: (hash: string) => Bundle,
  heldLevels: HeldLevels,
  usedLevels: Map<string, ContainerKekWireLevel>,
): ContainerKeyingPathResponse | null {
  const levels = fillKekLevels(path, heldLevels, usedLevels);
  if (!levels) return null;
  return {
    ...path,
    path: path.path.map(resolve),
    containerKeks: levels.map((kek) => ({
      ...kek,
      containerManifestHistory: kek.containerManifestHistory.map(resolve),
    })),
  };
}

/**
 * Null for any wire inconsistency or an omission `held` (bundles),
 * `heldLevels` (KEK levels by digest) or `heldDirectories` (directory
 * payloads by organization state hash) cannot fill; the caller treats either
 * as a shape failure.
 */
export function decodeContainerWriterProjection(
  value: unknown,
  held: ReadonlyMap<string, ServedBundle> = new Map(),
  heldLevels: HeldLevels = new Map(),
  heldDirectories: HeldDirectoryPayloads = new Map(),
): ContainerWriterProjectionResponse | null {
  const parsed = ContainerWriterProjectionWireResponseSchema.safeParse(value);
  if (!parsed.success) {
    return null;
  }
  const { bundles, omittedBundles, ...projection } = parsed.data;
  const usedDirectories = collectUsedDirectories(
    projection.policyEvidence,
    heldDirectories,
  );
  const policyEvidence = decodeProjectionPolicyEvidence(
    projection.policyEvidence,
    heldDirectories,
  );
  const resolve = bundleResolver(bundles, omittedBundles, held);
  const usedLevels = new Map<string, ContainerKekWireLevel>();
  const path = resolve
    ? decodeKeyingPath(projection, resolve, heldLevels, usedLevels)
    : null;
  return path && policyEvidence
    ? withHeldCitations(
        { ...projection, ...path, policyEvidence },
        omittedBundles,
        held,
        usedLevels,
        usedDirectories,
      )
    : null;
}

/** See {@link decodeContainerWriterProjection}. */
export function decodeDocumentWriterProjection(
  value: unknown,
  held: ReadonlyMap<string, ServedBundle> = new Map(),
  heldLevels: HeldLevels = new Map(),
  heldDirectories: HeldDirectoryPayloads = new Map(),
): DocumentWriterProjectionResponse | null {
  const parsed = DocumentWriterProjectionWireResponseSchema.safeParse(value);
  if (!parsed.success) {
    return null;
  }
  const { bundles, omittedBundles, ...projection } = parsed.data;
  const usedDirectories = collectUsedDirectories(
    projection.policyEvidence,
    heldDirectories,
  );
  const policyEvidence = decodeProjectionPolicyEvidence(
    projection.policyEvidence,
    heldDirectories,
  );
  const resolve = bundleResolver(bundles, omittedBundles, held);
  if (!resolve || !policyEvidence) {
    return null;
  }
  const usedLevels = new Map<string, ContainerKekWireLevel>();
  const authorizingContainerPaths: ContainerKeyingPathResponse[] = [];
  for (const path of projection.authorizingContainerPaths) {
    const decoded = decodeKeyingPath(path, resolve, heldLevels, usedLevels);
    if (!decoded) return null;
    authorizingContainerPaths.push(decoded);
  }
  const [firstPath, ...otherPaths] = authorizingContainerPaths;
  if (!firstPath) return null;
  return withHeldCitations(
    {
      ...projection,
      policyEvidence,
      authorizingContainerPaths: [firstPath, ...otherPaths],
      documentContainerManifestHistory:
        projection.documentContainerManifestHistory.map(resolve),
      documentManifest: resolve(projection.documentManifest),
      documentManifestContainerPaths:
        projection.documentManifestContainerPaths.map((path) =>
          path.map(resolve),
        ),
      documentManifestHistory: projection.documentManifestHistory.map(resolve),
    },
    omittedBundles,
    held,
    usedLevels,
    usedDirectories,
  );
}
