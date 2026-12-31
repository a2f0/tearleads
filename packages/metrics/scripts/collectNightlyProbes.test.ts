import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseNightlyProbesHistory } from "../src/probes/nightlyProbes";
import type { CollectNightlyProbesOptions } from "../src/probes/nightlyProbesCollectorLogic";
import type {
  NightlyHardwareInfo,
  NightlyProbeName,
} from "../src/probes/nightlyProbesTypes";
import {
  type NightlyCollectorDeps,
  runNightlyProbesCollector,
} from "./collectNightlyProbes";
import type { SubprocessResult } from "./nightlyProbesLiveSites";

const REV_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const REV_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const HW: NightlyHardwareInfo = {
  platform: "darwin",
  arch: "arm64",
  cpuModel: "Apple M2 Pro",
};

function okRes(stdout: string): SubprocessResult {
  return { exitCode: 0, stdout, stderr: "", timedOut: false };
}

function wasmJson(crates: ReadonlyArray<Record<string, unknown>> = []): string {
  return JSON.stringify({
    stripped: { rawBytes: 1_000_000, gzipBytes: 400_000 },
    report: { crateGroups: crates },
  });
}

function browserEntry(browser: string, coldMs: number) {
  return {
    browser,
    engineWorker: {
      coldInit: { total: { medianMs: coldMs } },
      queries: {
        searchDocuments: { medianMs: 0.8 },
        readDocument: { medianMs: 0.2 },
        indexedLookup: { medianMs: 0.1 },
      },
      transactions: { saveDocumentTx: { medianMs: 12 } },
      memory: {
        workerWasmLinearMemoryBytes: 8_000_000,
        cdpWorkerJsHeapUsedBytes: 4_000_000,
      },
    },
  };
}

function ewPayload(
  entries: readonly ReturnType<typeof browserEntry>[],
): string {
  return JSON.stringify({
    bundleSizes: { totals: { engineWorkerBundle: { gzipBytes: 3_000_000 } } },
    browsers: entries,
  });
}

async function withTempOut(
  prefix: string,
  fn: (dir: string, outPath: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    await fn(dir, join(dir, "nightly-probes.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeOpts(
  outPath: string,
  probes: readonly NightlyProbeName[],
  force = false,
): CollectNightlyProbesOptions {
  return { outPath, force, probes, timeoutMs: 10_000, json: true, help: false };
}

function runCollector(
  dir: string,
  outPath: string,
  probes: readonly NightlyProbeName[],
  deps: NightlyCollectorDeps,
  force = false,
) {
  return runNightlyProbesCollector(makeOpts(outPath, probes, force), {
    repoRoot: dir,
    hardware: HW,
    ...deps,
  });
}

describe("runNightlyProbesCollector orchestration", () => {
  test("runs build:runtime on new HEAD, falls back per browser, skips+touches on unchanged HEAD, and refuses hardware mismatch", async () => {
    await withTempOut("tearleads-np-orch-", async (dir, outPath) => {
      const seenCommands: string[] = [];
      let head = REV_A;
      let clockMs = Date.parse("2026-12-20T08:00:00.000Z");

      const fakeRun = async (
        command: readonly string[],
      ): Promise<SubprocessResult> => {
        seenCommands.push(command.join(" "));
        if (command[0] === "git") return okRes(`${head}\n`);
        if (command.includes("build:runtime")) return okRes("built\n");
        if (command.includes("perf:engine-worker")) {
          const browsers = command[command.indexOf("--browsers") + 1] ?? "";
          const outJson = command[command.indexOf("--out-json") + 1] ?? "";
          if (browsers.includes(",") || browsers === "firefox") {
            return {
              exitCode: 1,
              stdout: "",
              stderr: "missing",
              timedOut: false,
            };
          }
          await writeFile(
            outJson,
            ewPayload([
              browserEntry(browsers, browsers === "chromium" ? 180 : 260),
            ]),
            "utf8",
          );
          return okRes("");
        }
        return okRes(wasmJson([{ crateGroup: "core", bytes: 50_000 }]));
      };

      const baseDeps = { runSubprocess: fakeRun, now: () => clockMs };
      const first = await runCollector(
        dir,
        outPath,
        ["wasmSize", "engineWorker"],
        baseDeps,
      );
      expect(first.skipped).toBe(false);
      if (first.skipped) throw new Error("expected recorded run");
      expect(first.status).toBe("partial");
      expect(seenCommands.some((cmd) => cmd.includes("build:runtime"))).toBe(
        true,
      );
      const saved1 = parseNightlyProbesHistory(
        JSON.parse(await readFile(outPath, "utf8")),
      );
      expect(
        saved1.runs[0]?.engineWorker.browsers.map((b) => b.browser),
      ).toEqual(["chromium", "webkit"]);

      // Ok subset run followed by unchanged HEAD skips & touches generatedAt without running probes.
      clockMs = Date.parse("2026-12-20T09:00:00.000Z");
      const okOnly = await runCollector(dir, outPath, ["wasmSize"], baseDeps);
      expect(okOnly.skipped).toBe(false);
      if (okOnly.skipped) throw new Error("expected recorded run");
      expect(okOnly.status).toBe("ok");

      seenCommands.length = 0;
      clockMs = Date.parse("2026-12-20T10:00:00.000Z");
      const skipped = await runCollector(dir, outPath, ["wasmSize"], baseDeps);
      expect(skipped).toEqual({
        skipped: true,
        reason: "revision-unchanged",
        revision: REV_A,
        generatedAt: "2026-12-20T10:00:00.000Z",
      });
      expect(seenCommands).toEqual(["git rev-parse HEAD"]);
      const touched = parseNightlyProbesHistory(
        JSON.parse(await readFile(outPath, "utf8")),
      );
      expect(touched.generatedAt).toBe("2026-12-20T10:00:00.000Z");
      expect(touched.runs).toHaveLength(2);

      // Hardware mismatch fails closed before running any probe.
      head = REV_B;
      await expect(
        runCollector(dir, outPath, ["wasmSize"], {
          ...baseDeps,
          hardware: { platform: "linux", arch: "x64", cpuModel: "AMD EPYC" },
        }),
      ).rejects.toThrow(/Hardware mismatch/);
    });
  });

  test("marks engineWorker and canaries failed without running them when build:runtime fails", async () => {
    await withTempOut("tearleads-np-buildfail-", async (dir, outPath) => {
      const seen: string[] = [];
      const fakeRun = async (
        command: readonly string[],
      ): Promise<SubprocessResult> => {
        seen.push(command.join(" "));
        if (command[0] === "git") return okRes(`${REV_A}\n`);
        if (command.includes("build:runtime")) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "cargo failed",
            timedOut: false,
          };
        }
        return okRes(wasmJson());
      };
      const receipt = await runCollector(
        dir,
        outPath,
        ["wasmSize", "engineWorker", "canaries"],
        {
          runSubprocess: fakeRun,
          now: () => Date.parse("2026-12-20T08:00:00.000Z"),
        },
        true,
      );
      expect(receipt.skipped).toBe(false);
      if (receipt.skipped) throw new Error("expected recorded run");
      expect(receipt.status).toBe("partial");
      expect(receipt.probes).toMatchObject({
        wasmSize: "ok",
        engineWorker: "failed",
        canaries: "failed",
      });
      expect(seen.some((cmd) => cmd.includes("perf:engine-worker"))).toBe(
        false,
      );
      expect(seen.some((cmd) => cmd.includes("perf:canaries"))).toBe(false);
    });
  });

  test("only re-runs missing browsers when combined engine-worker batch is partial", async () => {
    await withTempOut("tearleads-np-ewpart-", async (dir, outPath) => {
      const ewCalls: string[] = [];
      const fakeRun = async (
        command: readonly string[],
      ): Promise<SubprocessResult> => {
        if (command[0] === "git") return okRes(`${REV_A}\n`);
        if (command.includes("build:runtime")) return okRes("ok\n");
        if (command.includes("perf:engine-worker")) {
          const browsers = command[command.indexOf("--browsers") + 1] ?? "";
          const outJson = command[command.indexOf("--out-json") + 1] ?? "";
          ewCalls.push(browsers);
          const entries = browsers.includes(",")
            ? [browserEntry("chromium", 180), browserEntry("webkit", 260)]
            : [browserEntry(browsers, 210)];
          await writeFile(outJson, ewPayload(entries), "utf8");
        }
        return okRes("");
      };
      const receipt = await runCollector(
        dir,
        outPath,
        ["engineWorker"],
        {
          runSubprocess: fakeRun,
          now: () => Date.parse("2026-12-20T08:00:00.000Z"),
        },
        true,
      );
      expect(receipt.skipped).toBe(false);
      if (receipt.skipped) throw new Error("expected recorded run");
      expect(receipt.status).toBe("ok");
      expect(ewCalls).toEqual(["chromium,firefox,webkit", "firefox"]);
    });
  });

  test("serializes overlapping updates with O_EXCL lockfile so neither run is dropped", async () => {
    await withTempOut("tearleads-np-conc-", async (dir, outPath) => {
      const makeRunner =
        (rev: string) =>
        async (command: readonly string[]): Promise<SubprocessResult> => {
          if (command[0] === "git") return okRes(`${rev}\n`);
          await new Promise((resolve) => setTimeout(resolve, 40));
          return okRes(wasmJson());
        };
      const now = () => Date.parse("2026-12-20T08:05:00.000Z");
      const [first, second] = await Promise.all([
        runCollector(
          dir,
          outPath,
          ["wasmSize"],
          { runSubprocess: makeRunner(REV_A), now },
          true,
        ),
        runCollector(
          dir,
          outPath,
          ["wasmSize"],
          { runSubprocess: makeRunner(REV_B), now },
          true,
        ),
      ]);
      expect(first.skipped).toBe(false);
      expect(second.skipped).toBe(false);
      const saved = parseNightlyProbesHistory(
        JSON.parse(await readFile(outPath, "utf8")),
      );
      expect(new Set(saved.runs.map((r) => r.revision))).toEqual(
        new Set([REV_A, REV_B]),
      );
      expect(saved.runs).toHaveLength(2);
    });
  });
});
