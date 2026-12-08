export type WorkspaceRole =
  | "application"
  | "client-runtime"
  | "deployment-target"
  | "server"
  | "shared-library"
  | "test-support";

interface WorkspaceDefinition {
  readonly directory: string;
  readonly key: string;
  readonly packageName: string;
  readonly role: WorkspaceRole;
}

export const workspaceRegistry = [
  {
    directory: "api",
    key: "api",
    packageName: "@tearleads/api",
    role: "server",
  },
  {
    directory: "api-client",
    key: "apiClient",
    packageName: "@tearleads/api-client",
    role: "shared-library",
  },
  {
    directory: "api-cli",
    key: "apiCli",
    packageName: "@tearleads/api-cli",
    role: "server",
  },
  {
    directory: "api-shared",
    key: "apiShared",
    packageName: "@tearleads/api-shared",
    role: "shared-library",
  },
  {
    directory: "app",
    key: "app",
    packageName: "app",
    role: "application",
  },
  {
    directory: "app-domain",
    key: "appDomain",
    packageName: "@tearleads/app-domain",
    role: "shared-library",
  },
  {
    directory: "app-web",
    key: "appWeb",
    packageName: "app-web",
    role: "deployment-target",
  },
  {
    directory: "app-capacitor",
    key: "appCapacitor",
    packageName: "app-capacitor",
    role: "deployment-target",
  },
  {
    directory: "app-electrobun",
    key: "appElectrobun",
    packageName: "app-electrobun",
    role: "deployment-target",
  },
  {
    directory: "bob-and-alice",
    key: "bobAndAlice",
    packageName: "@tearleads/bob-and-alice",
    role: "test-support",
  },
  {
    directory: "chaos-monkey",
    key: "chaosMonkey",
    packageName: "@tearleads/chaos-monkey",
    role: "test-support",
  },
  {
    directory: "cli",
    key: "cli",
    packageName: "@tearleads/cli",
    role: "application",
  },
  {
    directory: "client-sdk",
    key: "clientSdk",
    packageName: "@tearleads/client-sdk",
    role: "client-runtime",
  },
  {
    directory: "core",
    key: "core",
    packageName: "@tearleads/core",
    role: "shared-library",
  },
  {
    directory: "crypto",
    key: "crypto",
    packageName: "@tearleads/crypto",
    role: "shared-library",
  },
  {
    directory: "diagnostics",
    key: "diagnostics",
    packageName: "@tearleads/diagnostics",
    role: "shared-library",
  },
  {
    directory: "encoding",
    key: "encoding",
    packageName: "@tearleads/encoding",
    role: "shared-library",
  },
  {
    directory: "keepass",
    key: "keepass",
    packageName: "@tearleads/keepass",
    role: "shared-library",
  },
  {
    directory: "loro",
    key: "loro",
    packageName: "@tearleads/loro",
    role: "shared-library",
  },
  {
    directory: "matrix-secrets",
    key: "matrixSecrets",
    packageName: "@tearleads/matrix-secrets",
    role: "shared-library",
  },
  {
    directory: "metrics",
    key: "metrics",
    packageName: "metrics",
    role: "deployment-target",
  },
  {
    directory: "performance",
    key: "performance",
    packageName: "@tearleads/performance",
    role: "application",
  },
  {
    directory: "sqlite-instance",
    key: "sqliteInstance",
    packageName: "@tearleads/sqlite-instance",
    role: "shared-library",
  },
  {
    directory: "sqlite-worker",
    key: "sqliteWorker",
    packageName: "@tearleads/sqlite-worker",
    role: "shared-library",
  },
  {
    directory: "test-utils",
    key: "testUtils",
    packageName: "@tearleads/test-utils",
    role: "test-support",
  },
  {
    directory: "ui",
    key: "ui",
    packageName: "@tearleads/ui",
    role: "shared-library",
  },
  {
    directory: "validators",
    key: "validators",
    packageName: "@tearleads/validators",
    role: "shared-library",
  },
  {
    directory: "website",
    key: "website",
    packageName: "website",
    role: "deployment-target",
  },
  {
    directory: "windowing",
    key: "windowing",
    packageName: "@tearleads/windowing",
    role: "shared-library",
  },
] as const satisfies readonly WorkspaceDefinition[];

export type WorkspaceKey = (typeof workspaceRegistry)[number]["key"];

export const workspaceDirectories = workspaceRegistry.map(
  (workspace) => workspace.directory,
);

export const workspacePaths = workspaceRegistry.map(
  (workspace) => `packages/${workspace.directory}`,
);

export const workspaceSourcePaths = Object.fromEntries(
  workspaceRegistry.map((workspace) => [
    workspace.key,
    `packages/${workspace.directory}/src`,
  ]),
) as Readonly<Record<WorkspaceKey, string>>;

export const deploymentTargetDirectories = workspaceRegistry
  .filter((workspace) => workspace.role === "deployment-target")
  .map((workspace) => workspace.directory);
