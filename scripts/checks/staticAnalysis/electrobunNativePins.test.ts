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
      const restoreNative = byName.get(
        "Restore Windows native @tearleads/core artifact",
      );
      const requireNative = byName.get(
        "Require restored Windows native @tearleads/core library",
      );
      const cargoCache = byName.get("Cache Cargo artifacts");
      const buildStep = byName.get("Build native @tearleads/core library");
      const onWindowsMiss = "steps.turbo-cache.outputs.windows_hit != 'true'";
      expect({
        buildIf: buildStep?.step.if,
        cargoIf: cargoCache?.step.if,
        probeId: probe?.step.id,
        requireIf: requireNative?.step.if,
        restoreIf: restore?.step.if,
        restoreNativeIf: restoreNative?.step.if,
      }).toEqual({
        buildIf: `${onWindowsMiss} && inputs.core_native_artifact == ''`,
        cargoIf: `${onWindowsMiss} && inputs.core_native_artifact == '' && steps.turbo-cache.outputs.native_hit != 'true'`,
        probeId: "turbo-cache",
        requireIf: `${onWindowsMiss} && inputs.core_native_artifact != ''`,
        restoreIf: onWindowsMiss,
        restoreNativeIf: `${onWindowsMiss} && inputs.core_native_artifact != ''`,
      });
      expect(
        (probe?.index ?? -1) < (restore?.index ?? -1) &&
          (restore?.index ?? -1) < (restoreNative?.index ?? -1) &&
          (restoreNative?.index ?? -1) < (requireNative?.index ?? -1) &&
          (probe?.index ?? -1) < (cargoCache?.index ?? -1) &&
          (cargoCache?.index ?? -1) < (buildStep?.index ?? -1),
      ).toBe(true);
      expect(requireNative?.step.run).toMatch(
        /test -s packages\/core\/pkg\/native\/tearleads_native\.dll[\s\S]*TEARLEADS_CORE_REQUIRE_NATIVE=1/,
      );
    }
  }

  const winNative = Bun.YAML.parse(
    await Bun.file(`${root}/.github/workflows/windows-native.yml`).text(),
  ) as Workflow;
  const { build: winNativeJob } = winNative.jobs;
  const winNativeSteps = winNativeJob?.steps ?? [];
  const winStep = (name: string) =>
    winNativeSteps.find((step) => step.name === name);
  const winIndex = (name: string) =>
    winNativeSteps.findIndex((step) => step.name === name);
  expect(winStep("Set up Rust")?.run).toMatch(
    new RegExp(
      `rustup toolchain install ${rustVersion.replaceAll(".", "\\.")} [\\s\\S]*RUSTUP_TOOLCHAIN=${rustVersion.replaceAll(".", "\\.")}`,
    ),
  );
  expect(winStep("Build native @tearleads/core library")?.run).toMatch(
    /env -u TEARLEADS_CORE_USE_PREBUILT_WASM bunx --no-install turbo run build:native --filter=@tearleads\/core[\s\S]*test -s packages\/core\/pkg\/native\/tearleads_native\.dll/,
  );
  expect({
    cargoIf: winStep("Cache Cargo artifacts")?.if,
    probeId: winStep("Check Turbo build cache")?.id,
    uploadAfterBuild:
      winIndex("Upload Windows native @tearleads/core artifact") >
      winIndex("Build native @tearleads/core library"),
  }).toEqual({
    cargoIf: "steps.turbo-cache.outputs.hit != 'true'",
    probeId: "turbo-cache",
    uploadAfterBuild: true,
  });
});
