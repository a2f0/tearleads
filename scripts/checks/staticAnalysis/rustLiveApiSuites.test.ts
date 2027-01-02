import { expect, test } from "bun:test";
import {
  buildUnifiedCargoBuildArgs,
  RUST_LIVE_API_SUITES,
  resolveRustLiveApiExecutables,
} from "../../testing/rustLiveApiSuites";

function cargoArtifact(
  pkg: string,
  name: string,
  kind: string,
  isTest: boolean,
  executable: string | null,
) {
  return JSON.stringify({
    reason: "compiler-artifact",
    manifest_path: `/repo/packages/core/crates/${pkg}/Cargo.toml`,
    executable,
    profile: { test: isTest },
    target: { name, kind: [kind] },
  });
}

test("buildUnifiedCargoBuildArgs compiles all live-API Rust targets in one Cargo invocation", () => {
  expect(buildUnifiedCargoBuildArgs()).toEqual([
    "cargo",
    "test",
    "--manifest-path",
    "packages/core/Cargo.toml",
    "--no-run",
    "--message-format=json-render-diagnostics",
    "-p",
    "tearleads-native",
    "-p",
    "tearleads-host",
    "-p",
    "tearleads-sim",
    "-p",
    "tearleads-cli",
    "--test",
    "conformance_live_api",
    "--test",
    "live_api_parity",
    "--test",
    "live_server_parity",
    "--test",
    "live_api_cli",
    "--bin",
    "tearleads",
  ]);
});

test("resolveRustLiveApiExecutables selects test harnesses in suite order and skips plain binaries", () => {
  const stdout = [
    "non-json progress line",
    cargoArtifact(
      "tearleads-cli",
      "tearleads",
      "bin",
      false,
      "/target/debug/tearleads",
    ),
    cargoArtifact(
      "tearleads-cli",
      "tearleads",
      "bin",
      true,
      "/target/debug/deps/tearleads-bin-test",
    ),
    cargoArtifact(
      "tearleads-cli",
      "live_api_cli",
      "test",
      true,
      "/target/debug/deps/live_api_cli-test",
    ),
    cargoArtifact(
      "tearleads-sim",
      "live_server_parity",
      "test",
      true,
      "/target/debug/deps/live_server_parity-test",
    ),
    cargoArtifact(
      "tearleads-host",
      "live_api_parity",
      "test",
      true,
      "/target/debug/deps/live_api_parity-test",
    ),
    cargoArtifact(
      "tearleads-native",
      "conformance_live_api",
      "test",
      true,
      "/target/debug/deps/conformance_live_api-test",
    ),
  ].join("\n");

  expect(
    resolveRustLiveApiExecutables(stdout).map(({ suite, executable }) => [
      suite.pkg,
      suite.targetName,
      executable,
    ]),
  ).toEqual([
    [
      "tearleads-native",
      "conformance_live_api",
      "/target/debug/deps/conformance_live_api-test",
    ],
    [
      "tearleads-host",
      "live_api_parity",
      "/target/debug/deps/live_api_parity-test",
    ],
    [
      "tearleads-sim",
      "live_server_parity",
      "/target/debug/deps/live_server_parity-test",
    ],
    ["tearleads-cli", "live_api_cli", "/target/debug/deps/live_api_cli-test"],
    ["tearleads-cli", "tearleads", "/target/debug/deps/tearleads-bin-test"],
  ]);
});

test("resolveRustLiveApiExecutables fails loudly when any test harness executable is missing", () => {
  expect(() =>
    resolveRustLiveApiExecutables(
      cargoArtifact(
        "tearleads-cli",
        "tearleads",
        "bin",
        false,
        "/target/debug/tearleads",
      ),
      RUST_LIVE_API_SUITES,
    ),
  ).toThrow("tearleads-native (--test conformance_live_api)");
});
