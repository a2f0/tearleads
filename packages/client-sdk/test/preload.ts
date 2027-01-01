// First, so an opt-in ML-DSA stand-in replaces signing before anything loads
// @tearleads/crypto. A no-op unless TEARLEADS_TEST_FAST_SIGNATURES=1.
import "@tearleads/crypto/fast-signatures-test-fixtures";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveNativeLibraryPath } from "@tearleads/core/native";
import { assertNativeCoreLibraryFresh } from "@tearleads/test-utils";

const REPO_PACKAGES_DIR = fileURLToPath(new URL("../..", import.meta.url));

// Pure SDK unit tests can run before building native core, while the engine
// suites bind directly to packages/core/pkg/native. Allow a missing library
// here, but refuse to run against a stale native binary on disk.
assertNativeCoreLibraryFresh({
  allowMissing: true,
  coreDir: join(REPO_PACKAGES_DIR, "core"),
  libraryPath: resolveNativeLibraryPath(),
  suiteName: "client-sdk test suite",
});
