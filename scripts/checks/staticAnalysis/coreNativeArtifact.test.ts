import { expect, test } from "bun:test";

const root = `${import.meta.dir}/../../..`;

interface Step {
  name?: string;
  run?: string;
  with?: { path?: string };
}

interface Workflow {
  jobs: { build?: { steps?: Step[] } };
}

test("the core artifact is uploaded only with the native library the app suite loads", async () => {
  const workflow = Bun.YAML.parse(
    await Bun.file(`${root}/.github/workflows/core-wasm.yml`).text(),
  ) as Workflow;
  const steps = workflow.jobs.build?.steps ?? [];
  const indexOf = (name: string) => steps.findIndex((s) => s.name === name);
  const build = indexOf("Build @tearleads/core WASM");
  const guard = indexOf("Require the native library in the artifact");
  const upload = indexOf("Upload @tearleads/core WASM artifact");
  expect(build).toBeGreaterThan(-1);
  // A cached build restores `pkg/**` instead of running the native build, so
  // the library is checked on disk, after the build and before the upload.
  expect(guard).toBeGreaterThan(build);
  expect(upload).toBeGreaterThan(guard);
  expect(steps[guard]?.run).toBe(
    "test -s packages/core/pkg/native/libtearleads_native.so",
  );
  expect(steps[upload]?.with?.path).toBe("packages/core/pkg");

  // The app suite's preload stops the run when the library is missing or
  // older than its Rust/Protobuf/ABI sources, so no engine test falls back to
  // another engine, fails one file at a time, or silently tests stale code.
  const preload = await Bun.file(`${root}/packages/app/happydom.ts`).text();
  expect(preload).toContain("assertNativeCoreLibraryBuilt();");
  expect(preload).toContain("assertNativeCoreLibraryFresh(");

  // Scenario suites (bob-and-alice, chaos-monkey) and client-sdk also wire
  // native library freshness guards through their Bun test preloads.
  for (const pkg of ["bob-and-alice", "chaos-monkey"] as const) {
    const bunfig = await Bun.file(`${root}/packages/${pkg}/bunfig.toml`).text();
    expect(bunfig).toContain('preload = ["./test/preload.ts"]');
    const pkgPreload = await Bun.file(
      `${root}/packages/${pkg}/test/preload.ts`,
    ).text();
    expect(pkgPreload).toContain("assertScenarioPreloadArtifactsFresh(");
  }
  const sdkPreload = await Bun.file(
    `${root}/packages/client-sdk/test/preload.ts`,
  ).text();
  expect(sdkPreload).toContain("assertNativeCoreLibraryFresh(");
});
