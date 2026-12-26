import { throwVerification } from "../core/shared";
import type { VerifiedContainerAccessManifest } from "./containerAccessTypes";

/*
 * These helpers are synchronous and run in loops, and one call into
 * `@tearleads/core` costs many times what they do, so they keep a TypeScript
 * implementation. The rules are the core's (`keying/container/grants/path.rs`),
 * which `verifyContainerAccessManifest` runs; `containerPathAccessParity.test.ts`
 * holds this file to them for any path, policies, and user.
 */

/**
 * Validates container path topology fail-closed before combining grants from
 * individually verified container heads.
 *
 * Empty paths return without throwing (an empty path carries no authority;
 * callers requiring a path, such as `requireContainerPathUserAccess`, refuse
 * empty paths first).
 *
 * Non-empty paths are checked synchronously in exact precedence order:
 * 1. **Root check** (`path[0]`): throws `KeyingVerificationError("missing_dependency",
 *    "${label} path must start at a root")` if `parentContainerId !== null` or
 *    `parentManifestHash !== null`.
 * 2. **Per-entry walk** (index `0` to `path.length - 1`, checking each entry
 *    before advancing):
 *    a. **Organization boundary**: throws `KeyingVerificationError("object_mismatch",
 *       "${label} path crosses organizations")` if `organizationId` differs from
 *       `path[0].state.organizationId`. Checked before duplicate/contiguity on
 *       the same entry.
 *    b. **Acyclicity & contiguity**: throws `KeyingVerificationError("missing_dependency",
 *       "${label} path is not contiguous")` if `containerId` was already seen
 *       (duplicate root/child or ancestor cycle) or `parentContainerId` does not
 *       equal the immediately preceding entry's `containerId` (skipped
 *       intermediate or swapped interior nodes).
 *
 * Creation-time `parentManifestHash` citations are intentionally not compared
 * to served ancestor heads so honest ancestor advancement (F1) remains accepted.
 *
 * @throws {KeyingVerificationError} Synchronous fail-closed refusal (`missing_dependency`
 *   or `object_mismatch`) when path topology is invalid.
 */
export function assertContainerPathIntegrity(
  path: readonly VerifiedContainerAccessManifest[],
  label: string,
): void {
  const root = path[0];
  // An empty path carries no authority; callers requiring a path reject it.
  if (!root) return;
  if (
    root.state.parentContainerId !== null ||
    root.state.parentManifestHash !== null
  ) {
    throwVerification(
      "missing_dependency",
      `${label} path must start at a root`,
    );
  }
  const seen = new Set<string>();
  for (const [index, manifest] of path.entries()) {
    if (manifest.state.organizationId !== root.state.organizationId) {
      throwVerification(
        "object_mismatch",
        `${label} path crosses organizations`,
      );
    }
    const parent = path[index - 1];
    if (
      seen.has(manifest.state.containerId) ||
      (parent && manifest.state.parentContainerId !== parent.state.containerId)
    ) {
      throwVerification(
        "missing_dependency",
        `${label} path is not contiguous`,
      );
    }
    seen.add(manifest.state.containerId);
  }
  // Do not compare creation-time parent hashes to served heads: an ancestor
  // can advance while a descendant retains its older signed citation (F1).
}
