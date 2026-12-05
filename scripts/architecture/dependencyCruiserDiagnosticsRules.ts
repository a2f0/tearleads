import type { IConfiguration } from "dependency-cruiser";
import {
  packageSourceRoot as sourceRoot,
  testFilePattern,
} from "./dependencySourceRoots";

const testFilesPattern = testFilePattern.source;

const browserOnlyDiagnosticsPattern =
  "^packages/diagnostics/src/(activity|apiNetworkFailure|browser|browserPrivacy)\\.ts$";
const serverOnlyDiagnosticsPattern =
  "^packages/diagnostics/src/(api|apiDiagnostics|apiRequestContext|apiVocabulary|discardReports|errorProperties|redaction|server|serverEvent|serverPrivacy)\\.ts$";
const apiOnlyDiagnosticsPattern =
  "^packages/diagnostics/src/(api|redaction)\\.ts$";

export const diagnosticsBoundaryRules = [
  {
    name: "diagnostics-browser-does-not-import-server",
    severity: "error",
    comment:
      "Browser diagnostics modules stay free of API/server vocabulary, discard reports, and redaction helpers so client bundles never pull server diagnostics code.",
    from: { path: browserOnlyDiagnosticsPattern },
    to: { path: serverOnlyDiagnosticsPattern },
  },
  {
    name: "diagnostics-server-does-not-import-browser",
    severity: "error",
    comment:
      "Server and API diagnostics modules stay free of browser activity vocabulary and client network-failure code so Worker bundles never pull client diagnostics code.",
    from: { path: serverOnlyDiagnosticsPattern },
    to: { path: browserOnlyDiagnosticsPattern },
  },
  {
    name: "server-packages-do-not-import-browser-diagnostics",
    severity: "error",
    comment:
      "API and server CLI packages consume server/API diagnostics entrypoints, never browser-only diagnostics.",
    from: {
      path: [sourceRoot.api, sourceRoot.apiCli, sourceRoot.apiShared],
      pathNot: testFilesPattern,
    },
    to: { path: browserOnlyDiagnosticsPattern },
  },
  {
    name: "browser-client-packages-do-not-import-server-diagnostics",
    severity: "error",
    comment:
      "Browser, mobile, SDK, UI, windowing, and website packages consume client diagnostics entrypoints, never server/API diagnostics.",
    from: {
      path: [
        sourceRoot.app,
        sourceRoot.appWeb,
        sourceRoot.appCapacitor,
        sourceRoot.clientSdk,
        sourceRoot.ui,
        sourceRoot.website,
        sourceRoot.windowing,
      ],
      pathNot: testFilesPattern,
    },
    to: { path: serverOnlyDiagnosticsPattern },
  },
  {
    name: "electrobun-renderer-does-not-import-server-diagnostics",
    severity: "error",
    comment:
      "Only the Electrobun Bun main process uses server diagnostics; the renderer uses the browser surface.",
    from: {
      path: `${sourceRoot.appElectrobun}renderer/`,
      pathNot: testFilesPattern,
    },
    to: { path: serverOnlyDiagnosticsPattern },
  },
  {
    name: "electrobun-does-not-import-api-only-diagnostics",
    severity: "error",
    comment:
      "Electrobun main uses @tearleads/diagnostics/server for its runtime, never API-only classification or server secret redaction.",
    from: {
      path: sourceRoot.appElectrobun,
      pathNot: testFilesPattern,
    },
    to: { path: apiOnlyDiagnosticsPattern },
  },
] satisfies NonNullable<IConfiguration["forbidden"]>;
