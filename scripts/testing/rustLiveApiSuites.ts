export interface RustLiveApiSuite {
  readonly pkg: string;
  readonly targetFlag: "--test" | "--bin";
  readonly targetKind: "test" | "bin";
  readonly targetName: string;
}

export const RUST_LIVE_API_SUITES: readonly RustLiveApiSuite[] = [
  {
    pkg: "tearleads-native",
    targetFlag: "--test",
    targetKind: "test",
    targetName: "conformance_live_api",
  },
  {
    pkg: "tearleads-host",
    targetFlag: "--test",
    targetKind: "test",
    targetName: "live_api_parity",
  },
  {
    pkg: "tearleads-sim",
    targetFlag: "--test",
    targetKind: "test",
    targetName: "live_server_parity",
  },
  {
    pkg: "tearleads-cli",
    targetFlag: "--test",
    targetKind: "test",
    targetName: "live_api_cli",
  },
  {
    pkg: "tearleads-cli",
    targetFlag: "--bin",
    targetKind: "bin",
    targetName: "tearleads",
  },
];

interface CargoArtifactMessage {
  readonly reason?: unknown;
  readonly manifest_path?: unknown;
  readonly executable?: unknown;
  readonly profile?: { readonly test?: unknown } | null;
  readonly target?: {
    readonly name?: unknown;
    readonly kind?: readonly unknown[];
  } | null;
}

export function buildUnifiedCargoBuildArgs(
  suites: readonly RustLiveApiSuite[] = RUST_LIVE_API_SUITES,
): string[] {
  const packages = [...new Set(suites.map((suite) => suite.pkg))];
  const args = [
    "cargo",
    "test",
    "--manifest-path",
    "packages/core/Cargo.toml",
    "--no-run",
    "--message-format=json-render-diagnostics",
  ];
  for (const pkg of packages) {
    args.push("-p", pkg);
  }
  for (const suite of suites) {
    args.push(suite.targetFlag, suite.targetName);
  }
  return args;
}

function matchesManifestPackage(manifestPath: unknown, pkg: string): boolean {
  if (typeof manifestPath !== "string") return false;
  return manifestPath.replaceAll("\\", "/").endsWith(`/${pkg}/Cargo.toml`);
}

function tryParseArtifactMessage(line: string): CargoArtifactMessage | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return JSON.parse(trimmed) as CargoArtifactMessage;
  } catch {
    return null;
  }
}

export function resolveRustLiveApiExecutables(
  cargoJsonStdout: string,
  suites: readonly RustLiveApiSuite[] = RUST_LIVE_API_SUITES,
): { readonly suite: RustLiveApiSuite; readonly executable: string }[] {
  const found = new Map<RustLiveApiSuite, string>();
  for (const line of cargoJsonStdout.split(/\r?\n/)) {
    const msg = tryParseArtifactMessage(line);
    if (
      msg?.reason !== "compiler-artifact" ||
      msg.profile?.test !== true ||
      typeof msg.executable !== "string" ||
      msg.executable.length === 0 ||
      !Array.isArray(msg.target?.kind)
    ) {
      continue;
    }
    for (const suite of suites) {
      if (
        msg.target.name === suite.targetName &&
        msg.target.kind.includes(suite.targetKind) &&
        matchesManifestPackage(msg.manifest_path, suite.pkg)
      ) {
        found.set(suite, msg.executable);
      }
    }
  }
  const resolved: {
    readonly suite: RustLiveApiSuite;
    readonly executable: string;
  }[] = [];
  for (const suite of suites) {
    const executable = found.get(suite);
    if (!executable) {
      throw new Error(
        `Cargo did not produce a test executable for ${suite.pkg} (${suite.targetFlag} ${suite.targetName})`,
      );
    }
    resolved.push({ suite, executable });
  }
  return resolved;
}
