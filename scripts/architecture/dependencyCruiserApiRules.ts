import {
  type ForbiddenRules,
  forbidRule,
  packageSourceRoot as sourceRoot,
  testFilePattern,
} from "./dependencySourceRoots";

const apiPaths = {
  access: `${sourceRoot.api}access/`,
  accessInternals: `${sourceRoot.api}access/(shared|read/internal|write/internal)/`,
  accessRead: `${sourceRoot.api}access/read/`,
  accessReadOrWrite: `${sourceRoot.api}access/(read|write)/`,
  accessSharedInternal: `${sourceRoot.api}access/shared/internal/`,
  accessWrite: `${sourceRoot.api}access/write/`,
  api: sourceRoot.api,
  apiCli: sourceRoot.apiCli,
  apiLayers: `${sourceRoot.api}(access|routes|services|workflows)/`,
  apiShared: sourceRoot.apiShared,
  routes: `${sourceRoot.api}routes/`,
  services: `${sourceRoot.api}services/`,
  testFiles: testFilePattern.source,
  testTs: "\\.test\\.ts$",
  workflows: `${sourceRoot.api}workflows/`,
} as const;

type ApiPathKey = keyof typeof apiPaths;
type ApiPathRef = ApiPathKey | readonly ApiPathKey[];

function resolveApiPath(ref: ApiPathRef): string | string[] {
  return typeof ref === "string"
    ? apiPaths[ref]
    : ref.map((key) => apiPaths[key]);
}

type ApiRuleSpec = readonly [
  name: string,
  from: ApiPathKey,
  to: ApiPathRef,
  comment: string,
  fromNot?: ApiPathRef,
];

const apiRuleSpecs: readonly ApiRuleSpec[] = [
  [
    "access-shared-internal-is-layer-neutral",
    "accessSharedInternal",
    "accessReadOrWrite",
    "Access shared internals are consumed by read and write APIs, so they must not depend back on either side.",
  ],
  [
    "access-read-does-not-depend-on-write",
    "accessRead",
    "accessWrite",
    "Read APIs and read internals must not depend on write APIs or write internals.",
    "testFiles",
  ],
  [
    "access-does-not-depend-on-services-or-workflows",
    "access",
    ["routes", "services", "workflows"],
    "Access APIs are low-level stores/resolvers and must not call routes, route-facing services, or transaction workflows.",
  ],
  [
    "non-access-code-uses-public-access-apis",
    "api",
    "accessInternals",
    "Code outside access/ should import the public access/read and access/write modules, not implementation internals.",
    "access",
  ],
  [
    "routes-do-not-compose-access-directly",
    "routes",
    "access",
    "Production routes should call services instead of composing access read/write modules directly.",
    "testTs",
  ],
  [
    "routes-do-not-call-workflows-directly",
    "routes",
    "workflows",
    "Production routes should call service facades; services own runtime concerns and delegate transaction orchestration to workflows.",
    "testTs",
  ],
  [
    "services-do-not-compose-access-directly",
    "services",
    "access",
    "Production services should delegate access-plane reads and writes to workflows instead of importing access modules directly.",
    "testTs",
  ],
  [
    "services-do-not-depend-on-routes",
    "services",
    "routes",
    "Services are route-facing facades below routes, so they must not depend back on route modules.",
    "testFiles",
  ],
  [
    "workflows-do-not-depend-on-routes-or-services",
    "workflows",
    ["routes", "services"],
    "Workflows own transaction-scoped orchestration below services and must not depend back on routes or services.",
  ],
  [
    "api-support-code-does-not-compose-access-directly",
    "api",
    "access",
    "Production API support modules outside routes, services, workflows, and access must not compose access APIs directly; move orchestration into workflows.",
    ["apiLayers", "testFiles"],
  ],
  [
    "api-cli-does-not-depend-on-api",
    "apiCli",
    "api",
    "The API CLI is a separate deployable entry package; shared server infrastructure belongs in api-shared.",
    "testFiles",
  ],
  [
    "api-does-not-depend-on-api-cli",
    "api",
    "apiCli",
    "The API server must not depend on CLI implementation code; shared server infrastructure belongs in api-shared.",
    "testFiles",
  ],
  [
    "api-shared-does-not-depend-on-api-or-cli",
    "apiShared",
    ["api", "apiCli"],
    "API shared source must stay below the API server and CLI packages.",
    "testFiles",
  ],
];

export const apiDependencyRules: ForbiddenRules = apiRuleSpecs.map(
  ([name, from, to, comment, fromNot]) =>
    forbidRule(
      name,
      {
        path: apiPaths[from],
        ...(fromNot !== undefined ? { pathNot: resolveApiPath(fromNot) } : {}),
      },
      { path: resolveApiPath(to) },
      comment,
    ),
);
