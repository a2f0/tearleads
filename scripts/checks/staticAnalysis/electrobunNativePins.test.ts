import { expect, test } from "bun:test";

const root = `${import.meta.dir}/../../..`;

interface Step {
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
    const nativeBuild = steps.find(({ run }) =>
      run?.includes("packages/core/scripts/buildNative.sh"),
    )?.run;
    expect(nativeBuild, `${jobName} builds tearleads_native.dll`).toBeDefined();
    expect(nativeBuild, `${jobName} requires native library`).toContain(
      "TEARLEADS_CORE_REQUIRE_NATIVE=1",
    );
  }
});
