import { startHttpCounterProxy } from "../inProcess/httpCounterProxy";
import { runInProcessProbe } from "../inProcessProbe";
import { openFolderAccount } from "../realtime/folderTree";
import { coldPull } from "./coldPull";
import {
  type HydrationMeasurement,
  measureHydrations,
} from "./measureHydration";
import { hydrationUsage, parseHydrationOptions } from "./options";
import { formatHydration, summarizeHydrations } from "./summary";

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
        const account = await openFolderAccount(api.origin);
        try {
          await measureHydrations({
            account,
            options,
            traffic,
            http: httpProxy.snapshot,
            pull: (keyPackage, expectedFolders) =>
              coldPull({
                origin: httpProxy.origin,
                trustOrigin: api.origin,
                keyPackage,
                expectedFolders,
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
