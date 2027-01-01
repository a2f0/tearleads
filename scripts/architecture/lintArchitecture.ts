import { requireGitRoot } from "../lib/checkRoot";
import { withTypeScript } from "../lib/typescriptApi";
import { findApiClientSurfaceViolations } from "./apiClientSurface";
import { apiTransportCheck } from "./apiTransport";
import {
  type ArchitectureCheck,
  type ArchitectureCheckResult,
  createListCheck,
  createModuleSpecifierCheck,
  createSourceTextCheck,
  listExactSourceFile,
  listProductionSourceFiles,
  listTestSourceFiles,
} from "./checkFactories";
import {
  clientSdkPackageJsonPath,
  clientSdkRootWorkflowFacadeReExports,
  findClientSdkDataPackageExports,
  findClientSdkPackageExportContractViolations,
  findClientSdkPackageStatusViolations,
  findClientSdkPublicApiDocsViolations,
  findClientSdkWorkflowTaxonomyDocsViolations,
  findClientSdkWorkspaceDependencyViolations,
} from "./clientSdkPackageContract";
import { runDependencyCruiserCheck } from "./dependencyCruiserCheck";
import { packageSourcePath } from "./dependencySourceRoots";
import { subsystemChecks } from "./subsystemChecks";
import { miniAppNames } from "./subsystems";
import { findWorkspaceRegistryViolations } from "./workspaceRegistryContract";

const appSrc = packageSourcePath.app;
const appDomainSrc = packageSourcePath.appDomain;
const sdkSrc = packageSourcePath.clientSdk;
const appPresentationEntryPoints = [
  `${appSrc}/components`,
  `${appSrc}/document-types`,
  `${appSrc}/mini-apps`,
  `${appSrc}/shell`,
  `${appSrc}/tray-apps`,
];
const appDomainSourceEntryPoints = [appDomainSrc];
const appMiniAppBusSourcePath = `${appSrc}/mini-apps/shared/bus/bus.tsx`;
const appPaneProviderSourcePath = `${appSrc}/shell/pane/runtime/PaneProvider.tsx`;
const appTearleadsSubscriptionHelperPath = `${appSrc}/providers/sdk/useTearleadsSubscription.ts`;
const appProductionSourceEntryPoints = [appSrc];
const appTestSourceEntryPoints = [appSrc];
const appTestHelperEntryPoints = ["packages/app/test/helpers"];
const clientSdkSourceEntryPoints = [sdkSrc];
const clientSdkTestHelperEntryPoints = ["packages/client-sdk/test/helpers"];
const clientSdkClientFacadeIndexPath = `${sdkSrc}/client/index.ts`;
const clientSdkRootIndexPath = `${sdkSrc}/index.ts`;
const clientSdkRootAllowedExactReExports = new Set([
  "./client",
  "./engine",
  "./engine-workflows/org/defaultProvisionedSystemContainers",
  "./stores/container-contents/types",
  "./stores/documents/types",
  "./Tearleads",
  "./TearleadsOptions",
  ...clientSdkRootWorkflowFacadeReExports,
]);
const clientSdkRootAllowedPrefixes = [
  "./data/backup/",
  "./data/blobs/",
  "./data/containers/shared/",
  "./data/documents/",
  "./data/keyingProjectionVerification/",
  "./data/principals/",
  "./data/shared/",
  "./data/sqlite/availability/",
  "./data/sync/",
  ...clientSdkRootWorkflowFacadeReExports.map((prefix) => `${prefix}/`),
] as const;
const directSyncExternalStorePattern = /\buseSyncExternalStore\b/;
// Flags raw SQL-executor handles threaded through presentation code. Coupled to
// the `ExecSql`/`execSql` names by design: if those symbols are renamed this
// check silently stops matching, so rename in lockstep.
const rawSqlExecutorPattern = /\b(?:ExecSql|execSql)\b/;
// Forbids prefixed compatibility aliases (`... as TearleadsFoo`) on the SDK root
// facade. Scanned line by line, so a rare multiline `as\n  TearleadsFoo` would
// slip through — acceptable since the codebase keeps aliases on one line.
const clientSdkPrefixedFacadeAliasPattern =
  /\bas\s+(?:Tearleads[A-Z][A-Za-z0-9_]*|TEARLEADS_[A-Z0-9_]+)/;
// A curated substring heuristic keeping product/app-window vocabulary out of
// SDK source. It is a *subset* of the mini-apps (the words most likely to
// leak), NOT derived from miniAppNames: matching every mini-app word (e.g.
// "notes", "contacts", "identity") would false-positive on SDK identifiers.
// As a substring match it can over-match inside larger identifiers (accepted).
const clientSdkProductUiVocabularyPattern =
  /\b(?:Explorer|MiniApp|OrgManager|explorer|mini-apps?|org-manager)/;

async function listAppSourceFilesOutsideTearleadsSubscriptionHelper(
  dirPath: string,
): Promise<string[]> {
  const productionSourceFiles = await listProductionSourceFiles(dirPath);
  return productionSourceFiles.filter(
    (filePath) => filePath !== appTearleadsSubscriptionHelperPath,
  );
}

function isReactImport(specifier: string): boolean {
  return specifier === "react" || specifier.startsWith("react/");
}

function isAppTestHelperImport(specifier: string): boolean {
  return /(?:^|\/)test\/helpers(?:\/|$)/.test(specifier);
}

// Matches an import of a `@tearleads/client-sdk/<subpath>` package subpath
// (the subpath entry itself or anything beneath it).
function clientSdkSubpathImport(
  subpath: string,
): (specifier: string) => boolean {
  const entry = `@tearleads/client-sdk/${subpath}`;
  return (specifier) =>
    specifier === entry || specifier.startsWith(`${entry}/`);
}

const isClientSdkDataImport = clientSdkSubpathImport("data");
const isClientSdkDocumentsImport = clientSdkSubpathImport("documents");
const isClientSdkWorkflowImport = clientSdkSubpathImport("workflows");
const isClientSdkStoreImport = clientSdkSubpathImport("stores");
const isClientSdkTestingImport = clientSdkSubpathImport("testing");

function isClientSdkStoreOrWorkflowImport(specifier: string): boolean {
  return (
    isClientSdkStoreImport(specifier) || isClientSdkWorkflowImport(specifier)
  );
}

function isUnsupportedClientSdkRootReExport(specifier: string): boolean {
  if (!specifier.startsWith(".")) {
    return false;
  }
  if (clientSdkRootAllowedExactReExports.has(specifier)) {
    return false;
  }
  return !clientSdkRootAllowedPrefixes.some((prefix) =>
    specifier.startsWith(prefix),
  );
}

// An import of a concrete mini-app or `mini-apps/shared/` (e.g. `../../explorer`).
// Built from the registry's mini-app list so it covers every mini-app on disk
// and cannot drift the way the previous hand-maintained alternation did (it had
// missed system-monitor and backup-restore).
const appMiniAppDirectoryImportPattern = new RegExp(
  `^(?:\\.\\./)+(?:${miniAppNames.join("|")})(?:/|$)`,
);

// The bus coordinates windows through @tearleads/windowing, the app-agnostic
// window and launcher package; every other workspace package, app runtime
// layer, sibling shared/ folder, and concrete mini-app is off limits.
function isAppMiniAppBusBoundaryImport(specifier: string): boolean {
  return (
    (specifier.startsWith("@tearleads/") &&
      specifier !== "@tearleads/windowing") ||
    /^(?:\.\.\/)+(?:providers|stores|document-types)(?:\/|$)/.test(specifier) ||
    /^\.\.\/(?!\.\.\/)/.test(specifier) ||
    appMiniAppDirectoryImportPattern.test(specifier)
  );
}

function isPaneRuntimeProviderBypassImport(specifier: string): boolean {
  return (
    specifier.startsWith("../../providers/") &&
    !specifier.startsWith("../../providers/AppRuntimeProvider")
  );
}

type ModuleSpecifierSpec = readonly [
  name: string,
  entryPoints: readonly string[],
  matches: (specifier: string) => boolean,
  message: string,
  listFiles?: (dirPath: string) => Promise<string[]>,
];

function moduleSpecifierChecks(
  specs: readonly ModuleSpecifierSpec[],
): ArchitectureCheck[] {
  return specs.map(([name, entryPoints, matches, message, listFiles]) =>
    createModuleSpecifierCheck({
      entryPoints,
      ...(listFiles ? { listFiles } : {}),
      matches,
      message,
      name,
    }),
  );
}

type SdkBoundaryKind = "data" | "docs" | "facades";

const sdkBoundaryKindConfig: Record<
  SdkBoundaryKind,
  {
    readonly matches: (specifier: string) => boolean;
    readonly suffix: string;
    readonly message: (subject: string) => string;
  }
> = {
  data: {
    matches: isClientSdkDataImport,
    suffix: "sdk-root-or-facades",
    message: (subject) =>
      `${subject} should import client SDK contracts from @tearleads/client-sdk or @tearleads/client-sdk/sqlite instead of @tearleads/client-sdk/data/* internals.`,
  },
  docs: {
    matches: isClientSdkDocumentsImport,
    suffix: "sdk-root-for-document-facade",
    message: (subject) =>
      `${subject} should import public document contracts from @tearleads/client-sdk.`,
  },
  facades: {
    matches: isClientSdkStoreOrWorkflowImport,
    suffix: "sdk-root-for-workflow-and-store-facades",
    message: (subject) =>
      `${subject} should import public store and workflow facade symbols from @tearleads/client-sdk.`,
  },
};

function sdkBoundaryChecks(
  namePrefix: string,
  verb: "use" | "uses",
  subject: string,
  entryPoints: readonly string[],
  kinds: readonly SdkBoundaryKind[],
  listFiles?: (dirPath: string) => Promise<string[]>,
): ArchitectureCheck[] {
  return kinds.map((kind) => {
    const config = sdkBoundaryKindConfig[kind];
    return createModuleSpecifierCheck({
      entryPoints,
      ...(listFiles ? { listFiles } : {}),
      matches: config.matches,
      message: config.message(subject),
      name: `${namePrefix}-${verb}-${config.suffix}`,
    });
  });
}

function listCheck<Item>(
  name: string,
  message: string,
  findItems: Parameters<typeof createListCheck<Item>>[0]["findItems"],
  formatItem: (item: Item) => string,
): ArchitectureCheck {
  return createListCheck({ findItems, formatItem, message, name });
}

const architectureChecks: ArchitectureCheck[] = [
  createSourceTextCheck({
    entryPoints: appPresentationEntryPoints,
    listFiles: listProductionSourceFiles,
    message:
      "App presentation files should go through stores or providers instead of accepting, passing, or importing raw ExecSql values.",
    name: "app-presentation-does-not-thread-raw-sql-executors",
    pattern: rawSqlExecutorPattern,
  }),
  ...moduleSpecifierChecks([
    [
      "app-domain-source-does-not-import-react",
      appDomainSourceEntryPoints,
      isReactImport,
      "Headless app-domain source must stay React-free so the CLI and non-React hosts can consume it directly.",
    ],
    [
      "client-sdk-source-does-not-import-react",
      clientSdkSourceEntryPoints,
      isReactImport,
      "Client SDK source should stay below React runtime and presentation code.",
    ],
    [
      "app-production-source-does-not-import-test-helpers",
      appProductionSourceEntryPoints,
      isAppTestHelperImport,
      "App test helpers belong under packages/app/test and must not be imported by production src files.",
    ],
  ]),
  createSourceTextCheck({
    entryPoints: appProductionSourceEntryPoints,
    listFiles: listAppSourceFilesOutsideTearleadsSubscriptionHelper,
    message:
      "App production code should centralize React external-store subscriptions in providers/sdk/useTearleadsSubscription.ts.",
    name: "app-production-centralizes-use-sync-external-store",
    pattern: directSyncExternalStorePattern,
  }),
  ...moduleSpecifierChecks([
    [
      "app-mini-app-bus-stays-sdk-independent",
      [appMiniAppBusSourcePath],
      isAppMiniAppBusBoundaryImport,
      "Mini-app bus should stay SDK-independent app window/message infrastructure; pass SDK-backed data, providers, stores, and concrete mini-app definitions in from callers.",
      listExactSourceFile,
    ],
    [
      "app-pane-provider-uses-runtime-provider-aggregate",
      [appPaneProviderSourcePath],
      isPaneRuntimeProviderBypassImport,
      "PaneProvider should delegate runtime provider ordering to providers/AppRuntimeProvider instead of importing individual app runtime providers.",
      listExactSourceFile,
    ],
  ]),
  ...sdkBoundaryChecks(
    "app-production",
    "uses",
    "App production code",
    appProductionSourceEntryPoints,
    ["data"],
  ),
  createModuleSpecifierCheck({
    entryPoints: appProductionSourceEntryPoints,
    matches: isClientSdkTestingImport,
    message:
      "App production code must not import nominal client SDK test fixtures.",
    name: "app-production-does-not-import-sdk-testing",
  }),
  ...sdkBoundaryChecks(
    "app-production",
    "uses",
    "App production code",
    appProductionSourceEntryPoints,
    ["docs"],
  ),
  ...moduleSpecifierChecks([
    [
      "app-production-does-not-import-sdk-workflows-directly",
      appProductionSourceEntryPoints,
      isClientSdkWorkflowImport,
      "App production code should use SDK root services, root document contracts, SQLite contracts, or app providers instead of importing SDK workflow facades directly.",
    ],
    [
      "app-production-does-not-import-sdk-stores-directly",
      appProductionSourceEntryPoints,
      isClientSdkStoreImport,
      "App production code should use SDK root services and app providers instead of importing SDK store facades directly.",
    ],
  ]),
  ...(
    [
      [
        "app-test-helpers",
        "App test helpers",
        appTestHelperEntryPoints,
        ["data", "docs", "facades"],
      ],
      [
        "app-tests",
        "App tests",
        appTestSourceEntryPoints,
        ["data", "docs", "facades"],
        listTestSourceFiles,
      ],
      [
        "client-sdk-tests",
        "Client SDK tests",
        clientSdkSourceEntryPoints,
        ["docs", "facades"],
        listTestSourceFiles,
      ],
      [
        "client-sdk-test-helpers",
        "Client SDK test helpers",
        clientSdkTestHelperEntryPoints,
        ["docs", "facades"],
      ],
    ] as const
  ).flatMap(([prefix, subject, entryPoints, kinds, listFiles]) =>
    sdkBoundaryChecks(prefix, "use", subject, entryPoints, kinds, listFiles),
  ),
  ...[
    listCheck(
      "client-sdk-package-status-stays-private-built-package",
      "Client SDK package metadata should match the documented private package contract with build-output exports.",
      findClientSdkPackageStatusViolations,
      (v) => `${clientSdkPackageJsonPath}: ${v.field} ${v.detail}`,
    ),
    listCheck(
      "client-sdk-local-dependencies-use-workspace-ranges",
      "Client SDK local package dependencies should use workspace:* while the SDK is source-consumed inside the monorepo.",
      findClientSdkWorkspaceDependencyViolations,
      (v) =>
        `${clientSdkPackageJsonPath}: ${v.dependencySection}.${v.dependencyName} is ${JSON.stringify(v.declaredRange)}`,
    ),
    listCheck(
      "client-sdk-package-exports-match-supported-entry-points",
      "Client SDK package exports should exactly match the documented root, engine-workflows, and SQLite entry points with explicit dist types and default targets.",
      findClientSdkPackageExportContractViolations,
      (v) => `${clientSdkPackageJsonPath}: ${v.exportPath} ${v.detail}`,
    ),
    ...(
      [
        [
          "client-sdk-public-api-docs-match-package-exports",
          "Client SDK public API docs should match the supported package export entry points exactly.",
          findClientSdkPublicApiDocsViolations,
        ],
        [
          "client-sdk-workflow-taxonomy-docs-match-package-exports",
          "Client SDK workflow taxonomy docs should list each exported workflow facade exactly once.",
          findClientSdkWorkflowTaxonomyDocsViolations,
        ],
      ] as const
    ).map(([name, message, findItems]) =>
      listCheck(
        name,
        message,
        findItems,
        (v) => `${v.docsPath}: ${v.entryName} ${v.detail}`,
      ),
    ),
    listCheck(
      "client-sdk-does-not-export-data-internals",
      "Client SDK data internals should stay package-internal; promote public contracts through the root entry point instead.",
      findClientSdkDataPackageExports,
      (exportPath) => `${clientSdkPackageJsonPath}: ${exportPath}`,
    ),
  ],
  createModuleSpecifierCheck({
    entryPoints: [clientSdkRootIndexPath],
    listFiles: listExactSourceFile,
    matches: isUnsupportedClientSdkRootReExport,
    message:
      "Client SDK root exports should only aggregate the Tearleads composition root and documented client, document, workflow, and store facades.",
    name: "client-sdk-root-exports-only-documented-facades",
  }),
  createSourceTextCheck({
    entryPoints: [clientSdkClientFacadeIndexPath],
    listFiles: listExactSourceFile,
    message:
      "Client SDK root facade exports should use canonical unprefixed names instead of prefixed compatibility aliases.",
    name: "client-sdk-root-facade-uses-unprefixed-names",
    pattern: clientSdkPrefixedFacadeAliasPattern,
  }),
  apiTransportCheck,
  listCheck(
    "api-client-exports-only-transport-surface",
    "@tearleads/api-client publishes only its transport surface from its root entry point. Import wire and protocol types from @tearleads/validators or @tearleads/crypto; extend apiClientRootExports in scripts/architecture/apiClientSurface.ts only for the transport itself.",
    (api) => findApiClientSurfaceViolations(api),
    (v) => `${v.path}: ${v.detail}`,
  ),
  createSourceTextCheck({
    entryPoints: clientSdkSourceEntryPoints,
    message:
      "Client SDK source should use platform workflow names and keep product/app window vocabulary in packages/app.",
    name: "client-sdk-workflows-use-platform-taxonomy",
    pattern: clientSdkProductUiVocabularyPattern,
  }),
  listCheck(
    "workspace-registry-matches-tooling",
    "The workspace registry must match package manifests, TypeScript, Knip, and dependency-cruiser coverage.",
    findWorkspaceRegistryViolations,
    (v) => `${v.surface}: ${v.detail}`,
  ),
  ...subsystemChecks,
];

export async function runArchitectureLint(): Promise<number> {
  const dependencyCruiserResult = await runDependencyCruiserCheck();
  const customResults = await withTypeScript((api) =>
    Promise.all(architectureChecks.map((check) => check.run(api))),
  );
  const checkResults = [
    dependencyCruiserResult,
    ...customResults.filter(
      (result): result is ArchitectureCheckResult => result !== undefined,
    ),
  ];

  for (const result of checkResults) {
    if (result.output.length === 0) {
      continue;
    }

    const write = result.failed ? console.error : console.log;
    write(result.output);
  }

  return checkResults.some((result) => result.failed) ? 1 : 0;
}

if (import.meta.main) {
  process.chdir(requireGitRoot());
  process.exitCode = await runArchitectureLint();
}
