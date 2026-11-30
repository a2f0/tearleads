import { captureInProcessApiStatements } from "../inProcess/apiStatements";
import { startHttpCounterProxy } from "../inProcess/httpCounterProxy";
import { runInProcessProbe } from "../inProcessProbe";
import { openFolderAccount } from "../realtime/folderTree";
import { coldPull, pullTimeoutMs } from "./coldPull";
import {
  type HydrationMeasurement,
  measureHydrations,
} from "./measureHydration";
import { hydrationUsage, parseHydrationOptions } from "./options";
import { quiet, TimelineRequestMetrics } from "./requestTimeline";
import { formatHydration, summarizeHydrations } from "./summary";

/** How long the seeding device must send nothing before a pull is counted. */
const SEED_QUIET_MS = 500;
const SEED_QUIET_TIMEOUT_MS = 120_000;

async function main(): Promise<void> {
  const options = parseHydrationOptions(process.argv.slice(2));
  if (!options) {
    console.log(hydrationUsage);
    return;
  }
  const measurements: HydrationMeasurement[] = [];
  const boundary =
    options.documentsPerFolder > 0
      ? "A newly signed-in client SDK on Bun over an empty in-memory SQLite database opening device-first reconciliation to pull the account's folder tree and per-folder notes until sync is idle, through a loopback HTTP wire-counting proxy against the in-process API on local PostgreSQL through a counting proxy; not a browser, workerd or Hyperdrive; --latency-ms is one fixed wait per request, not a network"
      : "A newly signed-in client SDK on Bun over an empty in-memory SQLite database pulling the account's folder tree as the command line does (memberships, folder listing, folder metadata until sync is idle), through a loopback HTTP wire-counting proxy against the in-process API on local PostgreSQL through a counting proxy; not a browser, workerd or Hyperdrive; it lists and downloads no documents, and --latency-ms is one fixed wait per request, not a network";
  await runInProcessProbe({
    scenario: "cold-folder-hydration",
    reportPrefix: "hydration",
    options,
    boundary,
    run: async ({ api, traffic, progress }) => {
      // Only the measured devices go through the proxy, so seeding the tree
      // is neither counted nor slowed by --latency-ms.
      const httpProxy = startHttpCounterProxy(api.origin, {
        latencyMs: options.latencyMs,
      });
      try {
        console.log("Registering an account through the SDK.");
        const seeding = new TimelineRequestMetrics();
        const account = await openFolderAccount(api.origin, {
          apiRequestMetrics: seeding,
        });
        try {
          await measureHydrations({
            account: {
              keyPackage: account.keyPackage,
              documents: account.documents,
              // The seeding device shares the PostgreSQL proxy, so nothing it
              // started may still be running when a pull is counted.
              async grow(size, fanout, documentsPerFolder = 0) {
                await account.grow(size, fanout, undefined, documentsPerFolder);
                await quiet(
                  seeding.timeline,
                  SEED_QUIET_MS,
                  SEED_QUIET_TIMEOUT_MS,
                );
              },
            },
            options,
            traffic,
            http: httpProxy.snapshot,
            ...(options.statements
              ? { apiStatements: () => captureInProcessApiStatements() }
              : {}),
            pull: (keyPackage, expectedFolders, expectedDocuments) =>
              coldPull({
                origin: httpProxy.origin,
                trustOrigin: api.origin,
                keyPackage,
                expectedFolders,
                expectedDocuments,
                timeoutMs: pullTimeoutMs(
                  expectedFolders,
                  options.latencyMs,
                  expectedDocuments,
                ),
              }),
            grown: (folders, documents, durationMs) =>
              console.log(
                `Grew to ${folders} folders${documents > 0 ? ` and ${documents} notes` : ""} in ${(durationMs / 1000).toFixed(1)} s.`,
              ),
            measured: async (measurement) => {
              measurements.push(measurement);
              console.log(formatHydration(measurement));
              if (measurement.apiSql?.truncated) {
                console.warn(
                  `Warning: API statement capture truncated at sample #${measurement.sample} (${measurement.folders} folders).`,
                );
              }
              await progress();
            },
          });
        } finally {
          account.close();
        }
      } finally {
        await httpProxy.stop();
      }
    },
    results: () => ({
      summary: summarizeHydrations(measurements),
      measurements,
    }),
  });
}

try {
  await main();
  process.exit(0);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
