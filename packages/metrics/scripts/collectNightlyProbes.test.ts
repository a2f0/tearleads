import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseNightlyProbesHistory } from "../src/nightlyProbes";
import {
  emptyCanariesProbe,
  emptyInventoryProbe,
} from "../src/nightlyProbesExtractors";
import type { NightlyHardwareInfo } from "../src/nightlyProbesTypes";
import { runNightlyProbesCollector } from "./collectNightlyProbes";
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

function browserPayload(browser: string, coldMs: number): string {
  return JSON.stringify({
    bundleSizes: { totals: { engineWorkerBundle: { gzipBytes: 3_000_000 } } },
    browsers: [
      {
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
      },
    ],
  });
}

describe("runNightlyProbesCollector orchestration", () => {
  test("runs build:runtime on new HEAD, falls back per browser, skips+touches on unchanged HEAD, and refuses hardware mismatch", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tearleads-np-orch-"));
    const outPath = join(dir, "nightly-probes.json");
    try {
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
          const browsersIdx = command.indexOf("--browsers");
          const outIdx = command.indexOf("--out-json");
          const browsers = command[browsersIdx + 1] ?? "";
          const outJson = command[outIdx + 1] ?? "";
          if (browsers.includes(",")) {
            // Force combined batch failure to exercise per-browser fallback.
            return {
              exitCode: 1,
              stdout: "",
              stderr: "firefox unavailable",
              timedOut: false,
            };
          }
          if (browsers === "firefox") {
            return {
              exitCode: 1,
              stdout: "",
              stderr: "missing",
              timedOut: false,
            };
          }
          await writeFile(
            outJson,
            browserPayload(browsers, browsers === "chromium" ? 180 : 260),
            "utf8",
          );
          return okRes("");
        }
        return okRes(
          JSON.stringify({
            stripped: { rawBytes: 1_000_000, gzipBytes: 400_000 },
            report: { crateGroups: [{ crateGroup: "core", bytes: 50_000 }] },
          }),
        );
      };

      const first = await runNightlyProbesCollector(
        {
          outPath,
          force: false,
          probes: ["wasmSize", "engineWorker"],
          timeoutMs: 10_000,
          json: true,
          help: false,
        },
        {
          repoRoot: dir,
          runSubprocess: fakeRun,
          hardware: HW,
          now: () => clockMs,
        },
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

      // Next run on same HEAD with all-ok wasmSize succeeds, then unchanged HEAD skips & touches generatedAt.
      seenCommands.length = 0;
      clockMs = Date.parse("2026-12-20T09:00:00.000Z");
      const okOnly = await runNightlyProbesCollector(
        {
          outPath,
          force: false,
          probes: ["wasmSize"],
          timeoutMs: 10_000,
          json: true,
          help: false,
        },
        {
          repoRoot: dir,
          runSubprocess: fakeRun,
          hardware: HW,
          now: () => clockMs,
        },
      );
      expect(okOnly.skipped).toBe(false);
      if (okOnly.skipped) throw new Error("expected recorded run");
      expect(okOnly.status).toBe("ok");

      seenCommands.length = 0;
      clockMs = Date.parse("2026-12-20T10:00:00.000Z");
      const skipped = await runNightlyProbesCollector(
        {
          outPath,
          force: false,
          probes: ["wasmSize"],
          timeoutMs: 10_000,
          json: true,
          help: false,
        },
        {
          repoRoot: dir,
          runSubprocess: fakeRun,
          hardware: HW,
          now: () => clockMs,
        },
      );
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
        runNightlyProbesCollector(
          {
            outPath,
            force: false,
            probes: ["wasmSize"],
            timeoutMs: 10_000,
            json: true,
            help: false,
          },
          {
            repoRoot: dir,
            runSubprocess: fakeRun,
            hardware: { platform: "linux", arch: "x64", cpuModel: "AMD EPYC" },
            now: () => clockMs,
          },
        ),
      ).rejects.toThrow(/Hardware mismatch/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("re-reads history before writing so concurrent runs are preserved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tearleads-np-conc-"));
    const outPath = join(dir, "nightly-probes.json");
    try {
      const concurrentRun = {
        date: "2026-12-20",
        recordedAt: "2026-12-20T08:05:00.000Z",
        revision: REV_A,
        status: "ok" as const,
        wasmSize: { status: "skipped" as const, crypto: null, engine: null },
        engineWorker: {
          status: "skipped" as const,
          bundleGzipBytes: null,
          browsers: [],
        },
        liveSites: { status: "skipped" as const, sites: [] },
        inventory: emptyInventoryProbe("skipped"),
        canaries: emptyCanariesProbe("skipped"),
      };
      const fakeRun = async (
        command: readonly string[],
      ): Promise<SubprocessResult> => {
        if (command[0] === "git") return okRes(`${REV_B}\n`);
        // Simulate another process writing outPath while our probe is in flight.
        await writeFile(
          outPath,
          JSON.stringify({
            schemaVersion: 1,
            generatedAt: concurrentRun.recordedAt,
            repo: "a2f0/tearleads",
            hardware: HW,
            runs: [concurrentRun],
          }),
          "utf8",
        );
        return okRes(
          JSON.stringify({
            stripped: { rawBytes: 1_000_000, gzipBytes: 400_000 },
            report: { crateGroups: [] },
          }),
        );
      };
      const receipt = await runNightlyProbesCollector(
        {
          outPath,
          force: true,
          probes: ["wasmSize"],
          timeoutMs: 10_000,
          json: true,
          help: false,
        },
        {
          repoRoot: dir,
          runSubprocess: fakeRun,
          hardware: HW,
          now: () => Date.parse("2026-12-20T08:04:00.000Z"),
        },
      );
      expect(receipt.skipped).toBe(false);
      const saved = parseNightlyProbesHistory(
        JSON.parse(await readFile(outPath, "utf8")),
      );
      expect(saved.runs.map((r) => r.revision)).toEqual([REV_A, REV_B]);
      expect(saved.runs[1]?.recordedAt).toBe("2026-12-20T08:05:01.000Z");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
