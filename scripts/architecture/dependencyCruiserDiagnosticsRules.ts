import type { IConfiguration } from "dependency-cruiser";
import {
  allPackageSourceRoots,
  packageSourceRoot as sourceRoot,
  testFilePattern,
} from "./dependencySourceRoots";

const testFilesPattern = testFilePattern.source;

const sharedCoreDiagnosticsPattern =
  "^packages/diagnostics/src/(budget|collectionPolicy|config|fetch|privacyCore|transportCore)\\.ts$";
const browserOnlyDiagnosticsPattern =
  "^packages/diagnostics/src/(activity|apiNetworkFailure|browser|browserPrivacy)\\.ts$";
const serverOnlyDiagnosticsPattern =
  "^packages/diagnostics/src/(api|apiDiagnostics|apiRequestContext|apiVocabulary|discardReports|errorProperties|redaction|server|serverEvent|serverPrivacy)\\.ts$";
const apiOnlyDiagnosticsPattern =
  "^packages/diagnostics/src/(api|apiDiagnostics|apiRequestContext|apiVocabulary|discardReports|redaction)\\.ts$";
const combinedDiagnosticsEntryPattern =
  "^packages/diagnostics/src/(privacy|transport)\\.ts$";

export const diagnosticsBoundaryRules = [
  {
    name: "diagnostics-shared-core-stays-neutral",
    severity: "error",
    comment:
      "Shared diagnostics core modules must not import browser-only, server-only, or combined entry modules so either surface can depend on them without cross-bleed.",
    from: { path: sharedCoreDiagnosticsPattern },
    to: {
      path: [
        browserOnlyDiagnosticsPattern,
        serverOnlyDiagnosticsPattern,
        combinedDiagnosticsEntryPattern,
      ],
    },
  },
  {
    name: "diagnostics-browser-does-not-import-server",
    severity: "error",
    comment:
      "Browser diagnostics modules stay free of API/server vocabulary and discard reports so client bundles never pull server diagnostics code.",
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
    name: "production-uses-scoped-diagnostics-entries",
    severity: "error",
    comment:
      "The combined privacy and transport entry points exist for cross-runtime tests; production hosts must import browser or server entry points so bundles stay isolated.",
    from: {
      path: [...allPackageSourceRoots],
      pathNot: [testFilesPattern, combinedDiagnosticsEntryPattern],
    },
    to: { path: combinedDiagnosticsEntryPattern },
  },
  {
    name: "server-packages-do-not-import-browser-diagnostics",
    severity: "error",
    comment:
      "API and server CLI packages consume server diagnostics entrypoints, never browser-only diagnostics.",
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
      "Browser, mobile, API client, SDK, UI, windowing, and website packages consume client diagnostics entrypoints, never server/API diagnostics.",
    from: {
      path: [
        sourceRoot.apiClient,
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
    name: "electrobun-non-main-does-not-import-server-diagnostics",
    severity: "error",
    comment:
      "Only the Electrobun Bun main process uses @tearleads/diagnostics/server; the renderer and its diagnostics config use the browser surface.",
    from: {
      path: sourceRoot.appElectrobun,
      pathNot: [
        testFilesPattern,
        "^packages/app-electrobun/src/bun/",
        "^packages/app-electrobun/src/diagnostics/mainProcess\\.ts$",
      ],
    },
    to: { path: serverOnlyDiagnosticsPattern },
  },
  {
    name: "electrobun-does-not-import-api-only-diagnostics",
    severity: "error",
    comment:
      "Electrobun main uses @tearleads/diagnostics/server for its runtime, never API-only vocabulary, classification, discard reports, or server secret redaction.",
    from: {
      path: sourceRoot.appElectrobun,
      pathNot: testFilesPattern,
    },
    to: { path: apiOnlyDiagnosticsPattern },
  },
] satisfies NonNullable<IConfiguration["forbidden"]>;
