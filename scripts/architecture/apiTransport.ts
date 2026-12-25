import {
  createSourceTextCheck,
  listProductionSourceFiles,
} from "./checkFactories";
import { packageSourcePath } from "./dependencySourceRoots";

// Every request to the Tearleads API goes through @tearleads/api-client, the
// one transport that measures, renews sessions, and classifies failures. This
// check scans client-side packages for raw network primitives. It is a line
// heuristic: a call, a `fetch` passed as a value, a global `.fetch`,
// XMLHttpRequest, WebSocket/EventSource construction, or sendBeacon.
export const rawNetworkPrimitivePattern =
  /(?<![\w$.])fetch\s*\(|\b(?:globalThis|window|self)\s*\.\s*fetch\b|(?:\?\?|\|\||[=:,(])\s*fetch\s*(?:[,;)]|$)|\bXMLHttpRequest\b|\bnew\s+(?:WebSocket|EventSource)\b|\bsendBeacon\b/;

export const apiTransportEntryPoints = [
  packageSourcePath.app,
  packageSourcePath.appCapacitor,
  packageSourcePath.appDomain,
  packageSourcePath.appElectrobun,
  packageSourcePath.appWeb,
  packageSourcePath.clientSdk,
  packageSourcePath.diagnostics,
  packageSourcePath.sqliteWorker,
  packageSourcePath.ui,
  packageSourcePath.website,
  packageSourcePath.windowing,
];

/**
 * Files that legitimately use the network outside the API client. Each one
 * talks to something other than the Tearleads API; docs/developer/api/api-network-failures.md
 * lists them for reviewers.
 */
export const nonApiNetworkSourceFiles: ReadonlyMap<string, string> = new Map([
  [
    `${packageSourcePath.app}/providers/seed/continuityAssetFetcher.ts`,
    "fetches same-origin Continuity seed assets from the static host",
  ],
  [
    `${packageSourcePath.appCapacitor}/device/capacitorScanner.ts`,
    "reads the captured photo from the WebView's local file URL",
  ],
  [
    `${packageSourcePath.appElectrobun}/bun/index.ts`,
    "Bun main-process request handlers (server-side fetch callbacks)",
  ],
  [
    `${packageSourcePath.appElectrobun}/renderer/electrobunFileSaver.ts`,
    "posts a download to the local Bun host bridge",
  ],
  [
    `${packageSourcePath.appElectrobun}/renderer/mainProcessTelemetryConsent.ts`,
    "posts the telemetry choice to the local Bun host bridge",
  ],
  [
    `${packageSourcePath.appElectrobun}/renderer/nativeBridgeClient.ts`,
    "posts authenticated native SQLite and disk blob RPCs to the local Bun host bridge",
  ],
  [
    `${packageSourcePath.appWeb}/page-core/fetchPageCore.ts`,
    "downloads the page's same-origin WebAssembly file from the static host",
  ],
  [
    `${packageSourcePath.appWeb}/worker/missingAssetWorker.ts`,
    "the app Worker's request handler and its static assets binding",
  ],
  [
    `${packageSourcePath.clientSdk}/sqlite/engine-worker/coLocatedRustSyncRunner.ts`,
    "executes HTTP and WebSocket host effects emitted by the co-located Rust tearleads-engine-wasm sync runtime inside a Dedicated Worker",
  ],
  [
    `${packageSourcePath.clientSdk}/sqlite/engine-worker/engineWorkerEntrypoint.ts`,
    "fetches the same-origin tearleads_engine_wasm.wasm static module inside the co-located Rust engine Dedicated Worker",
  ],
  [
    `${packageSourcePath.diagnostics}/core/fetch.ts`,
    "Sentry envelopes and the packaged sentry-assets.json",
  ],
  [
    `${packageSourcePath.sqliteWorker}/bunFetchLock.ts`,
    "routes SQLite wasm file: loads under Bun",
  ],
  ...["desktop", "linux", "macos", "windows"].map(
    (platform): [string, string] => [
      `${packageSourcePath.website}/${platform}Downloads.ts`,
      "installer metadata from the downloads bucket",
    ],
  ),
  [
    `${packageSourcePath.website}/worker/missingFileWorker.ts`,
    "the website Worker's request handler and its static assets binding",
  ],
]);

export async function listApiTransportSourceFiles(
  dirPath: string,
): Promise<string[]> {
  const files = await listProductionSourceFiles(dirPath);
  return files.filter((filePath) => !nonApiNetworkSourceFiles.has(filePath));
}

export const apiTransportCheck = createSourceTextCheck({
  entryPoints: apiTransportEntryPoints,
  listFiles: listApiTransportSourceFiles,
  message:
    "Requests to the Tearleads API go through @tearleads/api-client (via the client SDK). Move the call there, or list a non-API use in scripts/architecture/apiTransport.ts with its reason.",
  name: "api-requests-use-api-client-transport",
  pattern: rawNetworkPrimitivePattern,
});
