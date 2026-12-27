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

      const probeIndex = steps.findIndex(
        ({ name }) => name === "Check Turbo cache",
      );
      const restoreIndex = steps.findIndex(
        ({ name }) => name === "Restore @tearleads/core WASM",
      );
      const cargoCacheIndex = steps.findIndex(
        ({ name }) => name === "Cache Cargo artifacts",
      );
      const nativeBuildIndex = steps.findIndex(
        ({ name }) => name === "Build native @tearleads/core library",
      );
      expect(probeIndex, "persistence checks Turbo cache").toBeGreaterThan(-1);
      expect(steps[probeIndex]?.id).toBe("turbo-cache");
      expect(restoreIndex).toBeGreaterThan(probeIndex);
      expect(cargoCacheIndex).toBeGreaterThan(probeIndex);
      expect(nativeBuildIndex).toBeGreaterThan(cargoCacheIndex);
      expect(steps[restoreIndex]?.if).toBe(
        "steps.turbo-cache.outputs.windows_hit != 'true'",
      );
      expect(steps[nativeBuildIndex]?.if).toBe(
        "steps.turbo-cache.outputs.windows_hit != 'true'",
      );
      expect(steps[cargoCacheIndex]?.if).toBe(
        "steps.turbo-cache.outputs.windows_hit != 'true' && steps.turbo-cache.outputs.native_hit != 'true'",
      );
    }
  }
});
