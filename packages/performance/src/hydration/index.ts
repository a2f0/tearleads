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
  await runInProcessProbe({
    scenario: "cold-folder-hydration",
    reportPrefix: "hydration",
    options,
    boundary:
      "A newly signed-in client SDK on Bun over an empty in-memory SQLite database pulling the account's folder tree as the command line does (memberships, folder listing, folder metadata until sync is idle), through a loopback HTTP wire-counting proxy against the in-process API on local PostgreSQL through a counting proxy; not a browser, workerd or Hyperdrive; it lists and downloads no documents, and --latency-ms is one fixed wait per request, not a network",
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
              // The seeding device shares the PostgreSQL proxy, so nothing it
              // started may still be running when a pull is counted.
              async grow(size, fanout) {
                await account.grow(size, fanout);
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
            pull: (keyPackage, expectedFolders) =>
              coldPull({
                origin: httpProxy.origin,
                trustOrigin: api.origin,
                keyPackage,
                expectedFolders,
                timeoutMs: pullTimeoutMs(expectedFolders, options.latencyMs),
              }),
            grown: (folders, durationMs) =>
              console.log(
                `Grew to ${folders} folders in ${(durationMs / 1000).toFixed(1)} s.`,
              ),
            measured: async (measurement) => {
              measurements.push(measurement);
              console.log(formatHydration(measurement));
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
