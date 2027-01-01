import { diagnosticsBoundaryRules } from "./dependencyCruiserDiagnosticsRules";
import {
  allPackageSourceRoots,
  type ForbiddenRules,
  forbidRule,
  packageSourceRoot,
  testFilePattern,
} from "./dependencySourceRoots";

const testFiles = testFilePattern.source;
const performanceFrom = {
  path: packageSourceRoot.performance,
  pathNot: testFiles,
};
const nonPerformanceRoots = allPackageSourceRoots.filter(
  (root) => root !== packageSourceRoot.performance,
);

export const hostDependencyRules: ForbiddenRules = [
  forbidRule("performance-consumes-only-runtime-facades", performanceFrom, {
    path: allPackageSourceRoots.filter(
      (root) =>
        ![
          packageSourceRoot.performance,
          packageSourceRoot.api,
          packageSourceRoot.apiShared,
          packageSourceRoot.clientSdk,
          packageSourceRoot.core,
          packageSourceRoot.crypto,
          packageSourceRoot.sqliteWorker,
        ].includes(root),
    ),
  }),
  forbidRule("performance-consumes-public-sdk-facades", performanceFrom, {
    path: packageSourceRoot.clientSdk,
    pathNot: "^packages/client-sdk/src/(index|sqlite/index)\\.ts$",
  }),
  forbidRule(
    "performance-consumes-public-api-shared-adapters",
    performanceFrom,
    {
      path: packageSourceRoot.apiShared,
      pathNot:
        "^packages/api-shared/src/adapters/(postgresTransport|databaseStatementObserver)\\.ts$",
    },
    "The database probe uses the Workers transport; the statement capture observes the ORM's statements. Neither initializes a database.",
  ),
  forbidRule(
    "statement-observer-is-for-measurement",
    { path: nonPerformanceRoots, pathNot: testFiles },
    {
      path: "^packages/api-shared/src/adapters/databaseStatementObserver\\.ts$",
    },
    "A statement observer sees every statement's raw bind values, so only the performance harness and tests register one; production registers none.",
  ),
  forbidRule(
    "performance-consumes-api-test-runtime",
    performanceFrom,
    {
      path: packageSourceRoot.api,
      pathNot: "^packages/api/src/appTestRuntime\\.ts$",
    },
    "The realtime probe boots the API in-process through its published test runtime, as the bob-and-alice harness does.",
  ),
  forbidRule(
    "runtime-does-not-depend-on-performance-harness",
    { path: nonPerformanceRoots },
    { path: packageSourceRoot.performance },
    "Performance experiments consume public runtime APIs; runtime packages never import the harness.",
  ),
  forbidRule(
    "website-does-not-depend-on-app",
    { path: packageSourceRoot.website, pathNot: testFiles },
    { path: packageSourceRoot.app },
    "The website may share UI through @tearleads/ui, but it must not import the application implementation package.",
  ),
  ...diagnosticsBoundaryRules,
];
