import { computeContainerKekLevelDigest } from "@tearleads/crypto";
import type { KnownProjectionCitationsRequest } from "@tearleads/validators/request";
import {
  type AccessManifestBundleWireResponse,
  type ContainerKekWireLevel,
  type ContainerKeyingPathResponse,
  containerKekWireLevel,
  type DocumentWriterProjectionResponse,
  decodeContainerWriterProjectionBatch,
  decodeDocumentWriterProjectionBatch,
} from "@tearleads/validators/response";
import {
  type ServedAccessManifestBundleWireResponse,
  toServedAccessManifestBundle,
} from "@tearleads/validators/util";

/** The bytes one request cites: bundles by hash, KEK levels by digest. */
interface HeldCitations {
  readonly bundles: ReadonlyMap<string, ServedAccessManifestBundleWireResponse>;
  readonly kekLevels: ReadonlyMap<string, ContainerKekWireLevel>;
}

/** Ample for any preparation these tests need; more means no progress. */
const MAX_PREPARATION_ROUNDS = 64;

function knownCitations(
  held: HeldCitations,
): KnownProjectionCitationsRequest | undefined {
  if (held.bundles.size + held.kekLevels.size === 0) return undefined;
  return {
    ...(held.kekLevels.size > 0
      ? { kekLevels: [...held.kekLevels.keys()] }
      : {}),
    manifests: [...held.bundles.keys()],
  };
}

function keyingPathBundles(
  path: ContainerKeyingPathResponse,
): AccessManifestBundleWireResponse[] {
  return [
    ...path.path,
    ...path.containerKeks.flatMap((kek) => kek.containerManifestHistory),
  ];
}

/**
 * A device that cites what it holds, as the Rust engine does: each read sends
 * the hashes of its held bundles and KEK levels, and refills what the server
 * omitted from those bytes alone. The test holds a projection's bytes only
 * after verifying it. Nothing is refetched, so a server that omitted an
 * uncited bundle fails the read.
 */
export function createCitingDevice(input: {
  readonly origin: string;
  readonly token: string;
}) {
  const bundles = new Map<string, ServedAccessManifestBundleWireResponse>();
  const levels = new Map<string, ContainerKekWireLevel>();

  const held = async (): Promise<HeldCitations> => {
    const kekLevels = new Map<string, ContainerKekWireLevel>();
    for (const level of levels.values()) {
      const digest = await computeContainerKekLevelDigest(level);
      if (!digest) throw new Error("A held KEK level has no digest");
      kekLevels.set(digest, level);
    }
    return { bundles: new Map(bundles), kekLevels };
  };

  const query = async (
    path: string,
    target: object,
    cited: HeldCitations,
  ): Promise<unknown> => {
    for (let round = 0; round < MAX_PREPARATION_ROUNDS; round += 1) {
      const response = await fetch(`${input.origin}${path}`, {
        body: JSON.stringify({
          ...target,
          knownCitations: knownCitations(cited),
        }),
        headers: {
          Authorization: `Bearer ${input.token}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      });
      const body: unknown = await response.json();
      // A 202 asks for the same request again while history is prepared.
      if (response.status === 202) continue;
      if (response.status !== 200)
        throw new Error(`${path}: ${response.status} ${JSON.stringify(body)}`);
      return body;
    }
    throw new Error(`${path}: history preparation never finished`);
  };

  /** Reads one object, refilling what the server omitted from held bytes. */
  const read = async <P>(
    path: string,
    target: object,
    decode: (
      value: unknown,
      bundles: HeldCitations["bundles"],
      kekLevels: HeldCitations["kekLevels"],
    ) => readonly ({ projection: P } | { failure: unknown })[] | null,
  ): Promise<P> => {
    const cited = await held();
    const value = await query(path, target, cited);
    const item = decode(value, cited.bundles, cited.kekLevels)?.[0];
    if (!item || !("projection" in item))
      throw new Error(`${path}: expected a projection`);
    return item.projection;
  };

  const holdBundles = (values: readonly AccessManifestBundleWireResponse[]) => {
    // Held as the server sends them: in the served form.
    for (const bundle of values)
      bundles.set(bundle.manifestHash, toServedAccessManifestBundle(bundle));
  };
  const holdLevels = (path: ContainerKeyingPathResponse) => {
    // One level per container, its latest.
    for (const kek of path.containerKeks)
      levels.set(kek.containerId, containerKekWireLevel(kek));
  };

  return {
    readContainer: (containerId: string) =>
      read(
        "/containers/writer-projections/query",
        { containerIds: [containerId] },
        decodeContainerWriterProjectionBatch,
      ),
    readDocument: (documentId: string) =>
      read(
        "/documents/writer-projections/query",
        { documentIds: [documentId] },
        decodeDocumentWriterProjectionBatch,
      ),
    holdContainer: (projection: ContainerKeyingPathResponse) => {
      holdBundles(keyingPathBundles(projection));
      holdLevels(projection);
    },
    holdDocument: (projection: DocumentWriterProjectionResponse) => {
      for (const path of projection.authorizingContainerPaths) holdLevels(path);
      holdBundles([
        projection.documentManifest,
        ...projection.documentManifestHistory,
        ...projection.documentContainerManifestHistory,
        ...projection.documentManifestContainerPaths.flat(),
        ...projection.authorizingContainerPaths.flatMap(keyingPathBundles),
      ]);
    },
  };
}
