import type { VerifiedContainerAccessManifest } from "../containerAccess/containerAccessTypes";
import { assertContainerPathIntegrity } from "../containerAccess/containerParentAuthority";
import { throwVerification } from "../core/shared";

type Path = readonly VerifiedContainerAccessManifest[];

/**
 * `@tearleads/core` owns this rule (`assert_document_citation_scope` in
 * `keying/document/access/scope.rs`) and applies it for link-set and
 * attachment events. This copy remains for the write header's authority
 * checks, which are still TypeScript; it goes when they move.
 *
 * Historical readers reconstruct a path for every cited ancestor. Those
 * ancestor heads are evidence only when a scoped leaf's path contains them.
 * A writable path alone cannot license the rest of the citation set.
 */
export function assertDocumentCitationScope(input: {
  readonly dependencyManifestHashes?: readonly string[];
  readonly additionalDependencyHashes?: readonly string[];
  readonly label: string;
  readonly linkedContainerIds: readonly string[];
  readonly leafManifestHashes?: ReadonlySet<string>;
  readonly organizationId: string;
  readonly paths: readonly Path[];
  readonly targetPath?: Path | undefined;
}): void {
  for (const path of input.paths) {
    assertContainerPathIntegrity(path, input.label);
  }
  if (input.targetPath) {
    assertContainerPathIntegrity(input.targetPath, input.label);
  }
  const linkedIds = new Set(input.linkedContainerIds);
  const scopedPaths = input.paths.filter((path) => {
    const leaf = path.at(-1);
    return (
      leaf &&
      linkedIds.has(leaf.state.containerId) &&
      (!input.leafManifestHashes ||
        input.leafManifestHashes.has(leaf.manifestHash))
    );
  });
  const allowedHeads = [...scopedPaths.flat(), ...(input.targetPath ?? [])];
  if (
    allowedHeads.some(
      (head) => head.state.organizationId !== input.organizationId,
    )
  ) {
    throwVerification(
      "object_mismatch",
      `${input.label} authorizing path crosses organizations`,
    );
  }
  const allowedHashes = new Set(allowedHeads.map((head) => head.manifestHash));
  for (const path of input.paths) {
    if (
      path.length === 0 ||
      path.some((head) => !allowedHashes.has(head.manifestHash))
    ) {
      throwVerification(
        "object_mismatch",
        `${input.label} authorizing path is outside the signed target scope`,
      );
    }
  }
  const dependencies = new Set([
    ...allowedHashes,
    ...(input.additionalDependencyHashes ?? []),
  ]);
  if (input.dependencyManifestHashes?.some((hash) => !dependencies.has(hash))) {
    throwVerification(
      "missing_dependency",
      `${input.label} authorizing citation lacks a supplied path`,
    );
  }
}
