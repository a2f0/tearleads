import {
  KeyingVerificationError,
  type VerifiedContainerAccessManifest,
} from "@tearleads/crypto";
import { MAX_CONTAINER_PATH_LENGTH } from "@tearleads/validators/util";
import type { StoredManifestLineage } from "../containers/writerProjection/storedManifestLineage";
import {
  assertStoredDocumentContainerLineageFloors,
  assertStoredDocumentPathLineage,
} from "./storedDocumentPathLineage";

/** The loader must verify each exact stored head before returning it. */
export async function loadCitedDocumentContainerPaths(input: {
  readonly dependencyManifestHashes: readonly string[];
  readonly floorByContainerId?:
    | ReadonlyMap<string, VerifiedContainerAccessManifest>
    | undefined;
  readonly lineageByHash: StoredManifestLineage;
  readonly loadManifest: (
    hash: string,
  ) => Promise<VerifiedContainerAccessManifest>;
}): Promise<VerifiedContainerAccessManifest[][]> {
  const cited = new Map<string, VerifiedContainerAccessManifest>();
  const loaded = new Map<string, VerifiedContainerAccessManifest>();
  const loadManifest = async (hash: string) => {
    const cached = loaded.get(hash);
    if (cached) return cached;
    const manifest = await input.loadManifest(hash);
    if (manifest.manifestHash !== hash) {
      throw new KeyingVerificationError(
        "object_mismatch",
        "stored container dependency does not match its citation",
      );
    }
    loaded.set(hash, manifest);
    return manifest;
  };
  for (const hash of input.dependencyManifestHashes) {
    const manifest = await loadManifest(hash);
    if (cited.has(manifest.state.containerId)) {
      throw new KeyingVerificationError(
        "duplicate_entry",
        "document event cites two heads of one container",
      );
    }
    cited.set(manifest.state.containerId, manifest);
  }
  const paths = [...cited.values()].map((leaf) => {
    const reversed: VerifiedContainerAccessManifest[] = [];
    const seen = new Set<string>();
    let id: string | null = leaf.state.containerId;
    while (id !== null) {
      if (seen.has(id)) {
        throw new KeyingVerificationError(
          "object_mismatch",
          "cited container path contains a cycle",
        );
      }
      if (reversed.length >= MAX_CONTAINER_PATH_LENGTH) {
        throw new KeyingVerificationError(
          "object_mismatch",
          "container path exceeds maximum depth",
        );
      }
      seen.add(id);
      const manifest = cited.get(id);
      if (!manifest) {
        throw new KeyingVerificationError(
          "missing_dependency",
          `document event does not cite ancestor ${id}`,
        );
      }
      if (manifest.state.organizationId !== leaf.state.organizationId) {
        throw new KeyingVerificationError(
          "object_mismatch",
          "cited container path crosses organizations",
        );
      }
      reversed.push(manifest);
      id = manifest.state.parentContainerId;
    }
    return reversed.reverse();
  });
  if (input.floorByContainerId?.size) {
    await assertStoredDocumentContainerLineageFloors({
      citedByContainerId: cited,
      floorByContainerId: input.floorByContainerId,
      loadManifest,
      lineageByHash: input.lineageByHash,
    });
  }
  for (const path of paths) {
    await assertStoredDocumentPathLineage({
      path,
      loadManifest,
      lineageByHash: input.lineageByHash,
    });
  }
  return paths;
}
