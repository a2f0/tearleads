import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveNativeLibraryPath } from "@tearleads/core/native";
import {
  assertBuiltWorkspaceDepsFresh,
  assertNativeCoreLibraryFresh,
} from "@tearleads/test-utils";

const REPO_PACKAGES_DIR = fileURLToPath(new URL("../../..", import.meta.url));

/**
 * Fails fast before a scenario run when `@tearleads/client-sdk/dist` or the
 * local native `@tearleads/core` library is missing or older than its sources.
 * Intentionally omits fast test signatures so scenario suites always sign with
 * real ML-DSA-87 keys.
 */
export function assertScenarioPreloadArtifactsFresh(suiteName: string): void {
  assertBuiltWorkspaceDepsFresh(
    [
      {
        dir: join(REPO_PACKAGES_DIR, "client-sdk"),
        name: "@tearleads/client-sdk",
      },
    ],
    { suiteName },
  );
  assertNativeCoreLibraryFresh({
    coreDir: join(REPO_PACKAGES_DIR, "core"),
    libraryPath: resolveNativeLibraryPath(),
    suiteName,
  });
}
