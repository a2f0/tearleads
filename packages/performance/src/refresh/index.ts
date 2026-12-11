import { startHttpCounterProxy } from "../inProcess/httpCounterProxy";
import { runInProcessProbe } from "../inProcessProbe";
import { openReloadAccount } from "../reload/reloadAccount";
import { measureRefreshes, type RefreshMeasurement } from "./measureRefresh";
import { parseRefreshOptions, refreshUsage } from "./options";
import { runRefresh, showPeerFolder } from "./runRefresh";
import { formatRefresh, summarizeRefreshes } from "./summary";

async function main(): Promise<void> {
  const options = parseRefreshOptions(process.argv.slice(2));
  if (!options) {
    console.log(refreshUsage);
    return;
  }
  const measurements: RefreshMeasurement[] = [];
  await runInProcessProbe({
    scenario: "explorer-refresh",
    reportPrefix: "refresh",
    options,
    boundary:
      "The client SDK on Bun over in-memory SQLite, through a loopback HTTP wire-counting proxy against the in-process API on local PostgreSQL through a counting proxy; not a browser, workerd or Hyperdrive, with no socket open, and without the app shell's own requests",
    run: async ({ api, traffic, progress }) => {
      const httpProxy = startHttpCounterProxy(api.origin);
      try {
        console.log("Registering an account through the SDK.");
        const account = await openReloadAccount(
          httpProxy.origin,
          options.quietMs,
          {},
          api.origin,
        );
        try {
          await measureRefreshes({
            account,
            options,
            refresh: runRefresh,
            showPeerFolder,
            traffic,
            http: httpProxy.snapshot,
            grown: (documents, durationMs) =>
              console.log(
                `Grew to ${documents} notes in ${(durationMs / 1000).toFixed(1)} s.`,
              ),
            measured: async (measurement) => {
              measurements.push(measurement);
              console.log(formatRefresh(measurement));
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
      summary: summarizeRefreshes(measurements),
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
