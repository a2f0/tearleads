import type { IConfiguration } from "dependency-cruiser";
import {
  packageSourceRoot as sourceRoot,
  testFilePattern,
} from "./dependencySourceRoots";

type ForbiddenRules = NonNullable<IConfiguration["forbidden"]>;

const testFilesPattern = testFilePattern.source;

const apiLayer = {
  access: `${sourceRoot.api}access/`,
  accessInternals: `${sourceRoot.api}access/(shared|read/internal|write/internal)/`,
  accessRead: `${sourceRoot.api}access/read/`,
  accessReadOrWrite: `${sourceRoot.api}access/(read|write)/`,
  accessSharedInternal: `${sourceRoot.api}access/shared/internal/`,
  accessWrite: `${sourceRoot.api}access/write/`,
  routes: `${sourceRoot.api}routes/`,
  services: `${sourceRoot.api}services/`,
  workflows: `${sourceRoot.api}workflows/`,
} as const;

const apiRules = [
  {
    name: "access-shared-internal-is-layer-neutral",
    severity: "error",
    comment:
      "Access shared internals are consumed by read and write APIs, so they must not depend back on either side.",
    from: {
      path: apiLayer.accessSharedInternal,
    },
    to: {
      path: apiLayer.accessReadOrWrite,
    },
  },
  {
    name: "access-read-does-not-depend-on-write",
    severity: "error",
    comment:
      "Read APIs and read internals must not depend on write APIs or write internals.",
    from: {
      path: apiLayer.accessRead,
      pathNot: testFilesPattern,
    },
    to: {
      path: apiLayer.accessWrite,
    },
  },
  {
    name: "access-does-not-depend-on-services-or-workflows",
    severity: "error",
    comment:
      "Access APIs are low-level stores/resolvers and must not call routes, route-facing services, or transaction workflows.",
    from: {
      path: apiLayer.access,
    },
    to: {
      path: [apiLayer.routes, apiLayer.services, apiLayer.workflows],
    },
  },
  {
    name: "non-access-code-uses-public-access-apis",
    severity: "error",
    comment:
      "Code outside access/ should import the public access/read and access/write modules, not implementation internals.",
    from: {
      path: sourceRoot.api,
      pathNot: apiLayer.access,
    },
    to: {
      path: apiLayer.accessInternals,
    },
  },
  {
    name: "routes-do-not-compose-access-directly",
    severity: "error",
    comment:
      "Production routes should call services instead of composing access read/write modules directly.",
    from: {
      path: apiLayer.routes,
      pathNot: "\\.test\\.ts$",
    },
    to: {
      path: apiLayer.access,
    },
  },
  {
    name: "routes-do-not-call-workflows-directly",
    severity: "error",
    comment:
      "Production routes should call service facades; services own runtime concerns and delegate transaction orchestration to workflows.",
    from: {
      path: apiLayer.routes,
      pathNot: "\\.test\\.ts$",
    },
    to: {
      path: apiLayer.workflows,
    },
  },
  {
    name: "services-do-not-compose-access-directly",
    severity: "error",
    comment:
      "Production services should delegate access-plane reads and writes to workflows instead of importing access modules directly.",
    from: {
      path: apiLayer.services,
      pathNot: "\\.test\\.ts$",
    },
    to: {
      path: apiLayer.access,
    },
  },
  {
    name: "services-do-not-depend-on-routes",
    severity: "error",
    comment:
      "Services are route-facing facades below routes, so they must not depend back on route modules.",
    from: {
      path: apiLayer.services,
      pathNot: testFilesPattern,
    },
    to: {
      path: apiLayer.routes,
    },
  },
  {
    name: "workflows-do-not-depend-on-routes-or-services",
    severity: "error",
    comment:
      "Workflows own transaction-scoped orchestration below services and must not depend back on routes or services.",
    from: {
      path: apiLayer.workflows,
    },
    to: {
      path: [apiLayer.routes, apiLayer.services],
    },
  },
  {
    name: "api-support-code-does-not-compose-access-directly",
    severity: "error",
    comment:
      "Production API support modules outside routes, services, workflows, and access must not compose access APIs directly; move orchestration into workflows.",
    from: {
      path: sourceRoot.api,
      pathNot: [
        `${sourceRoot.api}(access|routes|services|workflows)/`,
        testFilesPattern,
      ],
    },
    to: {
      path: apiLayer.access,
    },
  },
] satisfies ForbiddenRules;

const apiPackageBoundaryRules = [
  {
    name: "api-cli-does-not-depend-on-api",
    severity: "error",
    comment:
      "The API CLI is a separate deployable entry package; shared server infrastructure belongs in api-shared.",
    from: {
      path: sourceRoot.apiCli,
      pathNot: testFilesPattern,
    },
    to: {
      path: sourceRoot.api,
    },
  },
  {
    name: "api-does-not-depend-on-api-cli",
    severity: "error",
    comment:
      "The API server must not depend on CLI implementation code; shared server infrastructure belongs in api-shared.",
    from: {
      path: sourceRoot.api,
      pathNot: testFilesPattern,
    },
    to: {
      path: sourceRoot.apiCli,
    },
  },
  {
    name: "api-shared-does-not-depend-on-api-or-cli",
    severity: "error",
    comment:
      "API shared source must stay below the API server and CLI packages.",
    from: {
      path: sourceRoot.apiShared,
      pathNot: testFilesPattern,
    },
    to: {
      path: [sourceRoot.api, sourceRoot.apiCli],
    },
  },
] satisfies ForbiddenRules;

export const apiDependencyRules = [
  ...apiRules,
  ...apiPackageBoundaryRules,
] satisfies ForbiddenRules;
