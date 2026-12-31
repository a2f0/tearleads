#!/usr/bin/env bun
/**
 * Builds the static metrics site into `packages/metrics/dist`, generates
 * favicons and the OpenGraph image via `agent-tool images build metrics`, and
 * optionally serves the built output locally with `--serve`.
 */

import { execFileSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadApiSurfaceHistory } from "../src/apiSurface";
import { loadCodebaseLinesHistory } from "../src/codebaseLines";
import {
  loadOptionalCiTimingsSummary,
  loadOptionalDeliverySummary,
} from "../src/delivery/ciDelivery";
import { loadEngineWorkerLedger } from "../src/engineWorker";
import { loadEpochLedger } from "../src/epochs/epochs";
import { loadFormalVerificationHistory } from "../src/formal/formalVerification";
import { loadCodeHealthHistory } from "../src/health/codeHealth";
import { loadMilestoneRegistry } from "../src/milestones";
import { loadOptionalNightlyProbes } from "../src/probes/nightlyProbes";
import { loadOptionalReviewsSummary } from "../src/reviews/reviews";
import { loadRustCoreBenchmarks } from "../src/rustCore";
import { renderSite } from "../src/site";
import { parseDeployEnvironment } from "../src/web";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(scriptDir, "..");
const repoRoot = resolve(packageDir, "..", "..");
const outDir = join(packageDir, "dist");
const resultsDir = join(repoRoot, "packages", "performance", "results");
const rustCoreBenchmarksPath = join(resultsDir, "rust-core", "benchmarks.json");
const engineWorkerLedgerPath = join(
  resultsDir,
  "engine-worker",
  "benchmarks.json",
);
const codebaseLinesPath = join(packageDir, "data", "codebaseLines.json");
const apiSurfacePath = join(packageDir, "data", "apiSurface.json");
const codeHealthPath = join(packageDir, "data", "codeHealth.json");
const formalPath = join(packageDir, "data", "formalVerification.json");
const milestonesPath = join(packageDir, "data", "milestones.json");

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function buildBrandImages(): void {
  const agentToolBin = join(repoRoot, "node_modules", ".bin", "agent-tool");
  execFileSync(
    agentToolBin,
    ["--repo", repoRoot, "images", "build", "metrics"],
    {
      cwd: repoRoot,
      stdio: "inherit",
    },
  );
}

export async function buildSite(): Promise<{
  readonly files: readonly string[];
}> {
  const {
    PUBLIC_ENVIRONMENT,
    REVIEWS_SUMMARY_PATH,
    REVIEWS_SUMMARY_MAX_AGE_HOURS,
    CI_TIMINGS_PATH,
    CI_TIMINGS_MAX_AGE_HOURS,
    DELIVERY_SUMMARY_PATH,
    DELIVERY_SUMMARY_MAX_AGE_HOURS,
    NIGHTLY_PROBES_PATH,
    NIGHTLY_PROBES_MAX_AGE_HOURS,
  } = process.env;
  const environment = parseDeployEnvironment(PUBLIC_ENVIRONMENT);
  const [
    epochs,
    codebase,
    codeHealth,
    apiSurface,
    formal,
    rustCore,
    engineWorker,
    milestones,
    reviews,
    ciTimings,
    delivery,
  ] = await Promise.all([
    loadEpochLedger(resultsDir),
    loadCodebaseLinesHistory(codebaseLinesPath),
    loadCodeHealthHistory(codeHealthPath),
    loadApiSurfaceHistory(apiSurfacePath),
    loadFormalVerificationHistory(formalPath),
    loadRustCoreBenchmarks(rustCoreBenchmarksPath),
    loadEngineWorkerLedger(engineWorkerLedgerPath),
    loadMilestoneRegistry(milestonesPath),
    loadOptionalReviewsSummary(
      REVIEWS_SUMMARY_PATH,
      REVIEWS_SUMMARY_MAX_AGE_HOURS,
    ),
    loadOptionalCiTimingsSummary(CI_TIMINGS_PATH, CI_TIMINGS_MAX_AGE_HOURS),
    loadOptionalDeliverySummary(
      DELIVERY_SUMMARY_PATH,
      DELIVERY_SUMMARY_MAX_AGE_HOURS,
    ),
  ]);
  const nightlyProbes = await loadOptionalNightlyProbes(
    NIGHTLY_PROBES_PATH,
    NIGHTLY_PROBES_MAX_AGE_HOURS,
  );
  const rendered = renderSite({
    epochs,
    codebase,
    codeHealth,
    apiSurface,
    formal,
    rustCore,
    engineWorker,
    milestones,
    nightlyProbes,
    ciTimings,
    delivery,
    reviews,
    environment,
  });

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  buildBrandImages();

  const written: string[] = [];
  for (const [relativePath, content] of rendered) {
    const target = join(outDir, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
    written.push(relativePath);
  }
  return { files: written };
}

function serveDist(port: number): void {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(request) {
      const pathname = new URL(request.url).pathname;
      const cleanPath =
        pathname === "/" ? "index.html" : pathname.replace(/^\/+/u, "");
      const candidate = Bun.file(join(outDir, cleanPath));
      if (await candidate.exists()) {
        const contentType =
          CONTENT_TYPES[extname(cleanPath)] ?? "application/octet-stream";
        return new Response(candidate, {
          headers: { "content-type": contentType },
        });
      }
      return new Response(Bun.file(join(outDir, "404.html")), {
        status: 404,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });
  console.log(`Serving Tearleads Metrics at http://localhost:${server.port}/`);
}

if (import.meta.main) {
  const result = await buildSite();
  console.log(
    `Built Tearleads Metrics into ${outDir} (${result.files.join(", ")})`,
  );
  if (process.argv.includes("--serve")) {
    const { PORT } = process.env;
    const port = Number(PORT ?? "4174");
    serveDist(Number.isFinite(port) && port > 0 ? port : 4174);
  }
}
