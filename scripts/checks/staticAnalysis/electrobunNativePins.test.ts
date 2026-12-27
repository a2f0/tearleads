import { expect, test } from "bun:test";

const root = `${import.meta.dir}/../../..`;

interface Step {
  id?: string;
  if?: string;
  name?: string;
  run?: string;
}

interface Job {
  steps?: Step[];
}

interface Workflow {
  jobs: Record<string, Job>;
}

async function readMiseRustVersion(): Promise<string> {
  const mise = await Bun.file(`${root}/.mise.toml`).text();
  const match = /^rust\s*=\s*"([^"]+)"/m.exec(mise);
  expect(match?.[1]).toBeDefined();
  return match?.[1] ?? "";
}

test("Linux Docker and Windows Electrobun lanes match the .mise.toml Rust pin and require libtearleads_native", async () => {
  const rustVersion = await readMiseRustVersion();
  const dockerfile = await Bun.file(
    `${root}/packages/app-electrobun/scripts/linuxRelease.Dockerfile`,
  ).text();
  expect(dockerfile).toMatch(
    new RegExp(
      `^FROM rust:${rustVersion.replaceAll(".", "\\.")}-bookworm@sha256:[a-f0-9]{64} AS rust-builder$`,
      "m",
    ),
  );
  expect(dockerfile).toContain("bash packages/core/scripts/buildNative.sh");
  expect(dockerfile).toContain(
    "COPY --from=rust-builder /workspace/packages/core/pkg/native/libtearleads_native.so /workspace/packages/core/pkg/native/libtearleads_native.so",
  );
  expect(dockerfile).toMatch(/^ENV TEARLEADS_CORE_REQUIRE_NATIVE=1$/m);

  const coreManifest = (await Bun.file(
    `${root}/packages/core/package.json`,
  ).json()) as { scripts?: Record<string, string> };
  expect(coreManifest.scripts?.["build:native"]).toBe(
    "bash ./scripts/buildNative.sh",
  );

  const workflow = Bun.YAML.parse(
    await Bun.file(`${root}/.github/workflows/electrobun-windows.yml`).text(),
  ) as Workflow;
  for (const jobName of ["persistence", "release"]) {
    const steps = workflow.jobs[jobName]?.steps ?? [];
    const rustSetup = steps.find(({ name }) => name === "Set up Rust")?.run;
    expect(rustSetup, `${jobName} installs pinned Rust`).toContain(
      `rustup toolchain install ${rustVersion} `,
    );
    expect(rustSetup, `${jobName} exports RUSTUP_TOOLCHAIN`).toContain(
      `RUSTUP_TOOLCHAIN=${rustVersion}`,
    );
    const nativeCommand =
      jobName === "persistence"
        ? "turbo run build:native --filter=@tearleads/core"
        : "packages/core/scripts/buildNative.sh";
    const nativeBuild = steps.find(
      ({ run }) => run?.includes(nativeCommand) && !run.includes("--dry=json"),
    )?.run;
    expect(nativeBuild, `${jobName} builds tearleads_native.dll`).toBeDefined();
    expect(
      nativeBuild,
      `${jobName} unsets TEARLEADS_CORE_USE_PREBUILT_WASM`,
    ).toContain("env -u TEARLEADS_CORE_USE_PREBUILT_WASM");
    expect(nativeBuild, `${jobName} requires native library`).toContain(
      "TEARLEADS_CORE_REQUIRE_NATIVE=1",
    );
    if (jobName === "persistence") {
      expect(
        nativeBuild,
        `${jobName} verifies cached or freshly built tearleads_native.dll`,
      ).toContain("test -s packages/core/pkg/native/tearleads_native.dll");

      const byName = new Map(
        steps.map((step, index) => [step.name ?? "", { index, step }]),
      );
      const probe = byName.get("Check Turbo cache");
      const restore = byName.get("Restore @tearleads/core WASM");
      const cargoCache = byName.get("Cache Cargo artifacts");
      const buildStep = byName.get("Build native @tearleads/core library");
      expect(probe?.step.id, "persistence checks Turbo cache").toBe(
        "turbo-cache",
      );
      expect(restore?.index).toBeGreaterThan(probe?.index ?? -1);
      expect(cargoCache?.index).toBeGreaterThan(probe?.index ?? -1);
      expect(buildStep?.index).toBeGreaterThan(cargoCache?.index ?? -1);
      const onWindowsMiss = "steps.turbo-cache.outputs.windows_hit != 'true'";
      expect(restore?.step.if).toBe(onWindowsMiss);
      expect(buildStep?.step.if).toBe(onWindowsMiss);
      expect(cargoCache?.step.if).toBe(
        `${onWindowsMiss} && steps.turbo-cache.outputs.native_hit != 'true'`,
      );
    }
  }
});
