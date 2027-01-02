export function ciDiffRange(
  base: string | undefined,
  head: string | undefined,
) {
  if (!base || /^0+$/.test(base)) return undefined;
  if (!/^[a-f0-9]{40}$/.test(base) || !head || !/^[a-f0-9]{40}$/.test(head)) {
    throw new Error("CI diff requires full base and head commit SHAs.");
  }
  return `${base}...${head}`;
}

/** `bun.lock` on each side of the diff; missing means it could not be read. */
export interface CiLockfiles {
  base?: string | undefined;
  head?: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withoutWorkspaceVersions(lockfile: string) {
  const parsed: unknown = Bun.JSONC.parse(lockfile);
  if (!isRecord(parsed)) throw new Error("bun.lock is not an object.");
  const { workspaces: entries } = parsed;
  if (!isRecord(entries)) throw new Error("bun.lock has no workspaces.");
  const workspaces = Object.entries(entries).map(([path, workspace]) => {
    if (!isRecord(workspace)) {
      throw new Error(`bun.lock workspace ${path} is not an object.`);
    }
    return [
      path,
      Object.fromEntries(
        Object.entries(workspace).filter(([key]) => key !== "version"),
      ),
    ];
  });
  return { ...parsed, workspaces: Object.fromEntries(workspaces) };
}

// A hand version bump rewrites the workspace `version` fields of bun.lock.
// Those fields change nothing any platform lane installs, so only a lockfile
// that differs elsewhere (dependencies, resolutions, integrity, the workspace
// set) exercises every lane. A lockfile that is missing or cannot be parsed
// counts as changed.
export function lockfileChangeIsCommon({ base, head }: CiLockfiles) {
  if (base === undefined || head === undefined) return true;
  try {
    return !Bun.deepEquals(
      withoutWorkspaceVersions(base),
      withoutWorkspaceVersions(head),
    );
  } catch {
    return true;
  }
}

type CiScopeKey = "bindings" | "core" | "native" | "proofs" | "terraform";

// Known workflow files that do not orchestrate every conditional lane.
// `.github/workflows/ci.yml`, `.github/actions/**`, and any unlisted workflow
// file fall through to `common = true` (fail-closed across all five scopes).
const WORKFLOW_SCOPES: Readonly<Record<string, readonly CiScopeKey[]>> = {
  // Always-on reusable workflows (validated directly by their own CI jobs).
  ".github/workflows/lint-static.yml": [],
  ".github/workflows/protocol-models.yml": [],
  // Always-on `core-wasm` also supplies `tearleads-core-wasm` to these two
  // conditional lanes (`core` and `windows-native` build Rust from source).
  ".github/workflows/core-wasm.yml": ["bindings", "native"],
  // Conditional reusable workflows and Windows DLL handoff consumers.
  ".github/workflows/core.yml": ["core"],
  ".github/workflows/windows-native.yml": ["core"],
  ".github/workflows/electrobun-windows.yml": ["core"],
  ".github/workflows/core-bindings.yml": ["bindings"],
  ".github/workflows/native-purchase-bridges.yml": ["native"],
  ".github/workflows/terraform.yml": ["terraform"],
  // Standalone cron, Kani/fuzz, release, and npm publish workflows.
  ".github/workflows/uncached-tests.yml": [],
  ".github/workflows/kani-and-fuzz.yml": [],
  ".github/workflows/cli-release.yml": [],
  ".github/workflows/client-sdk-publish.yml": [],
  ".github/workflows/windowing-publish.yml": [],
};

function workflowScopes(path: string): readonly CiScopeKey[] | undefined {
  return Object.hasOwn(WORKFLOW_SCOPES, path)
    ? WORKFLOW_SCOPES[path]
    : undefined;
}

function isCommonPath(path: string, lockfiles: CiLockfiles): boolean {
  if (path === "bun.lock") return lockfileChangeIsCommon(lockfiles);
  if (path.startsWith(".github/workflows/")) {
    return workflowScopes(path) === undefined;
  }
  return /^(\.github\/actions\/|scripts\/checks\/ci|\.mise\.toml$|\.nvmrc$|mise\.lock$|package\.json$)/.test(
    path,
  );
}

export function ciScopes(
  paths: readonly string[],
  lockfiles: CiLockfiles = {},
) {
  const common = paths.some((path) => isCommonPath(path, lockfiles));
  const hasWorkflowScope = (scope: CiScopeKey) =>
    paths.some((path) => workflowScopes(path)?.includes(scope) ?? false);
  return {
    // The Rust crates' tests replay the Lean vector fixtures, and compare the
    // local schema and the simulated server with their generated references.
    core:
      common ||
      hasWorkflowScope("core") ||
      paths.some(
        (path) =>
          /^(packages\/core\/|formal\/lean\/vectors\/)/.test(path) ||
          path === "generated/database/sqlite.json" ||
          path === "generated/openapi.json" ||
          path === "scripts/lib/installDependencies.sh",
      ),
    // The live-API suites run the built core against @tearleads/api and
    // @tearleads/client-sdk.
    bindings:
      common ||
      hasWorkflowScope("bindings") ||
      paths.some(
        (path) =>
          /^packages\/(core|api|api-shared|api-client|client-sdk|sqlite-instance|sqlite-worker|crypto|validators|encoding|diagnostics|loro|test-utils)\//.test(
            path,
          ) ||
          path === "scripts/testing/runRustLiveApiParity.ts" ||
          path === "scripts/testing/rustLiveApiSuites.ts" ||
          path === "scripts/lib/installDependencies.sh",
      ),
    native:
      common ||
      hasWorkflowScope("native") ||
      paths.some(
        (path) =>
          /^(packages\/app-capacitor\/|assets\/brand\/)/.test(path) ||
          path === "agent-tool.json" ||
          path === "scripts/lib/buildBrandImages.sh" ||
          path === "scripts/lib/installDependencies.sh" ||
          path === "scripts/lib/checkRoot.ts" ||
          path === "scripts/testing/runVerifiedTurbo.ts" ||
          path === "scripts/checks/testNativePurchaseBridge.sh",
      ),
    proofs:
      common ||
      hasWorkflowScope("proofs") ||
      paths.includes("scripts/lib/checkRoot.ts") ||
      paths.some((path) =>
        /^(formal\/lean\/|scripts\/protocol\/(generateProtocolProofVectors|leanTools)\.ts$)/.test(
          path,
        ),
      ),
    // Terraform formatting, TFLint, module tests, and deploy/wrangler parity.
    terraform:
      common ||
      hasWorkflowScope("terraform") ||
      paths.some((path) =>
        /^(terraform\/|\.tflint\.hcl$|scripts\/checks\/check(Terraform|InfrastructureParity|DownloadsDeployment|StorageDeployment)\.sh$|scripts\/deploy\/|packages\/[^/]+\/scripts\/(deploy|destroy)[^/]*\.sh$|packages\/[^/]+\/wrangler[^/]*\.jsonc$)/.test(
          path,
        ),
      ),
  };
}
