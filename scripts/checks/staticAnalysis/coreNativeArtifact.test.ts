import { expect, test } from "bun:test";

const root = `${import.meta.dir}/../../..`;

interface Step {
  name?: string;
  run?: string;
  uses?: string;
  with?: {
    path?: string;
    name?: string;
    pattern?: string;
    "merge-multiple"?: boolean;
  };
}

interface CoreWasmPart {
  name: string;
  tasks: string;
  artifact: string;
  verify: string;
}

interface Workflow {
  jobs: {
    build?: {
      strategy?: { matrix?: { include?: CoreWasmPart[] } };
      steps?: Step[];
    };
  };
}

test("the core artifacts include the native library and restore verifies every slice", async () => {
  const workflow = Bun.YAML.parse(
    await Bun.file(`${root}/.github/workflows/core-wasm.yml`).text(),
  ) as Workflow;
  const parts = workflow.jobs.build?.strategy?.matrix?.include ?? [];
  expect(parts.map((part) => part.name).toSorted()).toEqual([
    "engine-dev",
    "native",
    "wasm-app",
  ]);
  const wasmAppFiles = [
    "inline.js",
    "syncGlue.js",
    "tearleads_wasm.js",
    "tearleads_wasm_bg.wasm",
    "page/inline.js",
    "page/tearleads_page_wasm_bg.wasm",
    "engine/tearleads_engine_wasm.wasm",
  ] as const;
  const wasmAppPart = parts.find((part) => part.name === "wasm-app");
  expect(wasmAppPart?.tasks).toBe("build:wasm build:engine-wasm:app");
  for (const rel of wasmAppFiles) {
    expect(wasmAppPart?.verify, rel).toContain(`packages/core/pkg/${rel}`);
  }
  const engineDevPart = parts.find((part) => part.name === "engine-dev");
  expect(engineDevPart?.tasks).toBe("build:engine-wasm:dev");
  expect(engineDevPart?.verify).toBe(
    "test -s packages/core/pkg/engine-dev/tearleads_engine_wasm.wasm",
  );
  const nativePart = parts.find((part) => part.name === "native");
  expect(nativePart?.tasks).toBe("build:native");
  expect(nativePart?.verify).toBe(
    "test -s packages/core/pkg/native/libtearleads_native.so",
  );
  expect(nativePart?.artifact).toBe("tearleads-core-wasm-native");

  const steps = workflow.jobs.build?.steps ?? [];
  const indexOf = (name: string) => steps.findIndex((s) => s.name === name);
  const build = indexOf("Build @tearleads/core");
  const guard = indexOf("Require built @tearleads/core artifacts");
  const upload = indexOf("Upload @tearleads/core artifact");
  expect(build).toBeGreaterThan(-1);
  // A cached build restores `pkg/**` instead of running cargo, so outputs are
  // checked on disk after the build and before the upload.
  expect(guard).toBeGreaterThan(build);
  expect(upload).toBeGreaterThan(guard);
  expect(steps[guard]?.run).toBe("$" + "{{ matrix.verify }}");
  expect(steps[upload]?.with?.path).toBe("packages/core/pkg");

  const action = Bun.YAML.parse(
    await Bun.file(`${root}/.github/actions/use-core-wasm/action.yml`).text(),
  ) as { runs?: { steps?: Step[] } };
  const actionSteps = action.runs?.steps ?? [];
  const download = actionSteps.find(({ uses }) =>
    uses?.startsWith("actions/download-artifact@"),
  );
  expect(download?.with?.pattern).toBe("$" + "{{ inputs.artifact }}-*");
  expect(download?.with?.["merge-multiple"]).toBe(true);
  const restoreGuard = actionSteps.find(
    ({ name }) => name === "Require restored @tearleads/core artifacts",
  );
  for (const rel of [
    ...wasmAppFiles,
    "engine-dev/tearleads_engine_wasm.wasm",
    "native/libtearleads_native.so",
  ]) {
    expect(restoreGuard?.run, rel).toContain(rel);
  }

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
