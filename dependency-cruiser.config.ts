import type { IConfiguration } from "dependency-cruiser";
import { apiDependencyRules } from "./scripts/architecture/dependencyCruiserApiRules";
import { appDependencyRules } from "./scripts/architecture/dependencyCruiserAppRules";
import { clientSdkDependencyRules } from "./scripts/architecture/dependencyCruiserClientSdkRules";
import { dependencyCruiserDeploymentRules } from "./scripts/architecture/dependencyCruiserDeploymentRules";
import { hostDependencyRules } from "./scripts/architecture/dependencyCruiserHostRules";
import { runtimeDependencyRule } from "./scripts/architecture/dependencyCruiserRuntimeRule";
import {
  allPackageSourceRoots,
  deploymentTargetSourceRoots,
  type ForbiddenRules,
  forbidRule,
  packageSourceRoot as sourceRoot,
  testFilePattern,
  testSupportSourceRoots,
} from "./scripts/architecture/dependencySourceRoots";

// dependency-cruiser rule paths are regex-source strings, so use the `.source`
// of the shared test-file regex rather than restating the pattern.
const testFilesPattern = testFilePattern.source;
const noOrphanPathExemptionPattern = [
  "(^|/)\\.[^/]+\\.(js|cjs|mjs|ts|json)$",
  "\\.d\\.(c|m)?ts$",
  testFilesPattern,
  "(^|/)tsconfig\\.json$",
  "(^|/)(?:babel|webpack)\\.config\\.(?:js|cjs|mjs|ts|json)$",
  "^packages/(api-cli|api-shared|cli|performance)/src/index\\.ts$",
  "^packages/app-electrobun/src/(bun/index|renderer/(databaseWorker|index))\\.tsx?$",
  "^packages/app-web/src/(index\\.tsx|worker/missingAssetWorker\\.ts)$",
  // Wrangler aliases the development-only database drivers to these stubs.
  "^packages/api/src/worker/stubs/[^/]+\\.ts$",
  "^packages/app/src/test/",
  "^packages/sqlite-instance/src/(assets|index)\\.ts$",
  "^packages/sqlite-worker/src/assets\\.ts$",
  "^packages/core/src/(bunLoader|index|native)\\.ts$",
  "^packages/website/src/",
]
  .map((pattern) => `(?:${pattern})`)
  .join("|");

// Leaf-level support/test packages that higher layers build on. Everything NOT
// in this list is a product/server/deployment package, so a newly added
// top-level package is denied to lower layers by default rather than silently
// escaping the leaf-package import rules.
const leafSupportSourceRoots = [
  sourceRoot.crypto,
  sourceRoot.loro,
  sourceRoot.encoding,
  sourceRoot.diagnostics,
  sourceRoot.validators,
  sourceRoot.sqliteInstance,
  sourceRoot.sqliteWorker,
  sourceRoot.core,
  sourceRoot.bobAndAlice,
  sourceRoot.testUtils,
];
const productAndServerSourceRoots = allPackageSourceRoots.filter(
  (root) => !leafSupportSourceRoots.includes(root),
);

/** Forbids a leaf package's production source from importing any other package. */
function leafPackageRule(name: string, root: string, comment: string) {
  return forbidRule(
    name,
    { path: root, pathNot: testFilesPattern },
    { path: allPackageSourceRoots.filter((other) => other !== root) },
    comment,
  );
}

const standardRules: ForbiddenRules = [
  forbidRule(
    "no-circular",
    {},
    { circular: true },
    "Circular imports make module initialization order fragile and usually signal a boundary leak.",
  ),
  forbidRule(
    "not-to-unresolvable",
    {},
    {
      couldNotResolve: true,
      // TypeScript validates pre-compilation-only imports. Keeping them out of
      // this resolver rule also permits generated declaration references (for
      // example Astro's `.astro/types.d.ts`) before their build has run.
      preCompilationOnly: false,
      // Runtime-provided virtual modules: Workers (`cloudflare:workers`),
      // Astro (`astro:content`), and Bun native adapters (`bun:ffi`).
      pathNot: "^(cloudflare|astro|bun):",
    },
    "Cruised local and workspace-package source imports should resolve.",
  ),
  forbidRule(
    "no-non-package-json",
    {
      // Test-only dependencies may be supplied by the root test harness. Keep
      // the workspace declaration rule focused on shipped source.
      pathNot: [testFilesPattern, "^packages/[^/]+/test/"],
    },
    { dependencyTypes: ["npm-no-pkg", "npm-unknown"] },
    "Production npm imports must be declared in the importing workspace package manifest.",
  ),
  runtimeDependencyRule,
  forbidRule(
    "no-duplicate-dep-types",
    {},
    {
      moreThanOneDependencyType: true,
      dependencyTypesNot: ["type-only"],
    },
    "A package should not be declared through multiple dependency sections.",
  ),
  forbidRule(
    "no-orphans",
    { orphan: true, pathNot: noOrphanPathExemptionPattern },
    {},
    "A source module with no imports and no importers is usually dead or misplaced.",
  ),
];

const corePackageRules: ForbiddenRules = [
  leafPackageRule(
    "validators-stays-leaf",
    sourceRoot.validators,
    "Validators define wire contracts and low-level shape checks; they must not depend on other source packages.",
  ),
  leafPackageRule(
    "diagnostics-stays-leaf",
    sourceRoot.diagnostics,
    "Privacy filtering and diagnostics contracts must not depend on product or server implementation code.",
  ),
  leafPackageRule(
    "encoding-stays-leaf",
    sourceRoot.encoding,
    "Encoding helpers are leaf-level primitives and must not depend on other source packages.",
  ),
  leafPackageRule(
    "sqlite-instance-stays-leaf",
    sourceRoot.sqliteInstance,
    "The SQLite instance package only wraps the wasm distribution and must not depend on higher-level source packages.",
  ),
  leafPackageRule(
    "core-stays-leaf",
    sourceRoot.core,
    "The Rust/WASM protocol core package must stay a leaf support package with zero dependencies on higher-level source packages.",
  ),
  forbidRule(
    "crypto-does-not-depend-on-app-api-or-sdk-implementations",
    { path: sourceRoot.crypto, pathNot: testFilesPattern },
    { path: productAndServerSourceRoots },
    "Crypto is a lower-level protocol package and must not import application, API, or client SDK implementation code.",
  ),
  forbidRule(
    "loro-does-not-depend-on-app-api-or-sdk-implementations",
    { path: sourceRoot.loro, pathNot: testFilesPattern },
    { path: productAndServerSourceRoots },
    "Loro is a lower-level support package and must not import application, API, or client SDK implementation code.",
  ),
  forbidRule(
    "api-client-does-not-depend-on-runtime-implementations",
    { path: sourceRoot.apiClient, pathNot: testFilesPattern },
    {
      // api-client may share protocol contracts but not import itself's runtime;
      // every other product/server package is off-limits.
      path: productAndServerSourceRoots.filter(
        (root) => root !== sourceRoot.apiClient,
      ),
    },
    "API client source may share protocol contracts but must not import server, app, SDK, UI, or deployment implementation code.",
  ),
  forbidRule(
    "sqlite-worker-depends-only-on-sqlite-instance",
    { path: sourceRoot.sqliteWorker, pathNot: testFilesPattern },
    {
      path: allPackageSourceRoots.filter(
        (root) =>
          root !== sourceRoot.sqliteWorker &&
          root !== sourceRoot.sqliteInstance,
      ),
    },
    "SQLite worker source should stay storage-runtime focused and only depend on the SQLite instance package.",
  ),
  forbidRule(
    "production-source-does-not-import-test-support-packages",
    {
      path: allPackageSourceRoots.filter(
        (root) => !testSupportSourceRoots.includes(root),
      ),
      pathNot: testFilesPattern,
    },
    { path: [...testSupportSourceRoots] },
    "Test support packages are dev-only helpers and must not be imported by production source files.",
  ),
  forbidRule(
    "test-utils-does-not-depend-on-product-or-server-implementations",
    { path: sourceRoot.testUtils },
    {
      // Shared test utilities may compose protocol/client/storage helpers
      // (including api-client) but not product shells or server internals.
      path: productAndServerSourceRoots.filter(
        (root) => root !== sourceRoot.apiClient,
      ),
    },
    "Shared test utilities should compose protocol/client/storage helpers, not product shells or server internals.",
  ),
];

const uiRules: ForbiddenRules = [
  forbidRule(
    "ui-does-not-depend-on-app-or-website",
    { path: sourceRoot.ui, pathNot: testFilesPattern },
    { path: [sourceRoot.app, ...deploymentTargetSourceRoots] },
    "Shared UI must stay product-shell neutral and must not import deployment target implementation code.",
  ),
];

const windowingRules: ForbiddenRules = [
  forbidRule(
    "windowing-depends-on-no-workspace-package",
    { path: sourceRoot.windowing, pathNot: testFilesPattern },
    { path: "^packages/", pathNot: sourceRoot.windowing },
    "The windowing package is app-agnostic window state, chrome, and menus, published on its own, so it imports no other workspace package. App behavior reaches a window through slots such as Window's ContentBoundary.",
  ),
];

const appDomainRules: ForbiddenRules = [
  forbidRule(
    "app-domain-stays-headless",
    { path: sourceRoot.appDomain, pathNot: testFilesPattern },
    {
      path: [
        sourceRoot.app,
        sourceRoot.ui,
        sourceRoot.windowing,
        sourceRoot.api,
        sourceRoot.apiCli,
        sourceRoot.apiShared,
        ...deploymentTargetSourceRoots,
      ],
    },
    "The headless app-domain package stays React-free and below app, UI, windowing, server, and deployment packages.",
  ),
];

const dependencyCruiserConfig = {
  forbidden: [
    ...standardRules,
    ...apiDependencyRules,
    ...clientSdkDependencyRules,
    ...appDependencyRules,
    ...appDomainRules,
    ...corePackageRules,
    ...hostDependencyRules,
    ...dependencyCruiserDeploymentRules,
    ...uiRules,
    ...windowingRules,
  ],
  options: {
    // Keep external dependencies as terminal graph nodes so npm declaration
    // rules can inspect them without traversing third-party implementation.
    doNotFollow: {
      path: "node_modules",
    },
    enhancedResolveOptions: {
      conditionNames: ["types", "import", "default"],
      exportsFields: ["exports"],
    },
    // client-sdk's public exports intentionally point at gitignored build
    // output. Source aliases keep architecture checks build-order independent.
    tsConfig: {
      fileName: "scripts/architecture/dependencyCruiser.tsconfig.json",
    },
    tsPreCompilationDeps: "specify",
  },
} satisfies IConfiguration;

export default dependencyCruiserConfig;
