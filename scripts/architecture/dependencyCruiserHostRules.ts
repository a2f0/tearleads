import type { IConfiguration } from "dependency-cruiser";
import { diagnosticsBoundaryRules } from "./dependencyCruiserDiagnosticsRules";
import {
  allPackageSourceRoots,
  packageSourceRoot,
  testFilePattern,
} from "./dependencySourceRoots";

export const hostDependencyRules = [
  {
    name: "performance-consumes-only-runtime-facades",
    severity: "error",
    from: {
      path: packageSourceRoot.performance,
      pathNot: testFilePattern.source,
    },
    to: {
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
    },
  },
  {
    name: "performance-consumes-public-sdk-facades",
    severity: "error",
    from: {
      path: packageSourceRoot.performance,
      pathNot: testFilePattern.source,
    },
    to: {
      path: packageSourceRoot.clientSdk,
      pathNot: "^packages/client-sdk/src/(index|sqlite/index)\\.ts$",
    },
  },
  {
    name: "performance-consumes-public-api-shared-adapters",
    severity: "error",
    comment:
      "The database probe uses the Workers transport; the statement capture observes the ORM's statements. Neither initializes a database.",
    from: {
      path: packageSourceRoot.performance,
      pathNot: testFilePattern.source,
    },
    to: {
      path: packageSourceRoot.apiShared,
      pathNot:
        "^packages/api-shared/src/adapters/(postgresTransport|databaseStatementObserver)\\.ts$",
    },
  },
  {
    name: "statement-observer-is-for-measurement",
    severity: "error",
    comment:
      "A statement observer sees every statement's raw bind values, so only the performance harness and tests register one; production registers none.",
    from: {
      path: allPackageSourceRoots.filter(
        (root) => root !== packageSourceRoot.performance,
      ),
      pathNot: testFilePattern.source,
    },
    to: {
      path: "^packages/api-shared/src/adapters/databaseStatementObserver\\.ts$",
    },
  },
  {
    name: "performance-consumes-api-test-runtime",
    severity: "error",
    comment:
      "The realtime probe boots the API in-process through its published test runtime, as the bob-and-alice harness does.",
    from: {
      path: packageSourceRoot.performance,
      pathNot: testFilePattern.source,
    },
    to: {
      path: packageSourceRoot.api,
      pathNot: "^packages/api/src/appTestRuntime\\.ts$",
    },
  },
  {
    name: "runtime-does-not-depend-on-performance-harness",
    severity: "error",
    comment:
      "Performance experiments consume public runtime APIs; runtime packages never import the harness.",
    from: {
      path: allPackageSourceRoots.filter(
        (root) => root !== packageSourceRoot.performance,
      ),
    },
    to: { path: packageSourceRoot.performance },
  },
  {
    name: "website-does-not-depend-on-app",
    severity: "error",
    comment:
      "The website may share UI through @tearleads/ui, but it must not import the application implementation package.",
    from: { path: packageSourceRoot.website, pathNot: testFilePattern.source },
    to: { path: packageSourceRoot.app },
  },
  ...diagnosticsBoundaryRules,
] satisfies NonNullable<IConfiguration["forbidden"]>;
