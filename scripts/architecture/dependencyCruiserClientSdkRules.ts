import {
  type ForbiddenRules,
  forbidRule,
  packageSourceRoot,
  testFilePattern,
} from "./dependencySourceRoots";

const sdkSourceRoot = packageSourceRoot.clientSdk;
const sdkHelperRoot = sdkSourceRoot.replace(/src\/$/, "test/helpers/");
const testFiles = testFilePattern.source;
const testSupportFiles = [testFiles, "\\.(testFixtures|testUtils)\\.[tj]sx?$"];

// Directional tiers, lowest first: data -> workflows -> stores -> sync
// (background reconciliation) -> client (the facade and composition root).
const clientSdkLayer = {
  // The Tearleads composition root sits at the package root, beside its barrel.
  client: `${sdkSourceRoot}(client/|Tearleads\\.ts$)`,
  data: `${sdkSourceRoot}data/`,
  dataInternals: [
    `${sdkSourceRoot}data/persistence/`,
    `${sdkSourceRoot}data/sqlite/`,
    `${sdkSourceRoot}data/blobs/`,
    `${sdkSourceRoot}data/contacts/`,
    `${sdkSourceRoot}data/sync/`,
  ],
  reconciliation: `${sdkSourceRoot}sync/reconciliation/`,
  stores: `${sdkSourceRoot}stores/`,
  sync: `${sdkSourceRoot}sync/`,
  syncCoordinator: `${sdkSourceRoot}data/sync/(syncC|c)oordinator`,
  workflows: `${sdkSourceRoot}workflows/`,
};

// Test helpers sort into folders by the highest tier they load at run time.
const sdkHelperTier = {
  data: `${sdkHelperRoot}data/`,
  workflows: `${sdkHelperRoot}workflows/`,
};

const dataTierModules = [clientSdkLayer.data, sdkHelperTier.data];
const workflowTierModules = [
  ...dataTierModules,
  clientSdkLayer.workflows,
  sdkHelperTier.workflows,
];

const tierRoots = {
  data: {
    source: clientSdkLayer.data,
    helpers: sdkHelperTier.data,
    allowed: dataTierModules,
  },
  workflows: {
    source: clientSdkLayer.workflows,
    helpers: sdkHelperTier.workflows,
    allowed: workflowTierModules,
  },
} as const;

// A test loads only its own tier and the tiers below it, through source or
// helpers, so a change above that tier never reruns it. Each rule binds a
// tier's modules, tests, and test support, and the helpers of that tier, by
// induction over runtime imports; type-only imports stay allowed.
const testTierSpecs: readonly (readonly [
  tier: keyof typeof tierRoots,
  scope: "source" | "helpers",
  name: string,
  comment: string,
])[] = [
  [
    "data",
    "source",
    "client-sdk-data-tests-load-only-the-data-tier",
    "src/data tests and test support load only src/data and test/helpers/data at run time; a test that needs a workflow belongs beside that workflow.",
  ],
  [
    "data",
    "helpers",
    "client-sdk-data-test-helpers-load-only-the-data-tier",
    "test/helpers/data loads only src/data and other data helpers at run time; a helper that needs more sorts into a higher helper tier.",
  ],
  [
    "workflows",
    "source",
    "client-sdk-workflow-tests-load-only-data-and-workflows",
    "src/workflows tests and test support load only the data and workflow tiers and their helpers at run time.",
  ],
  [
    "workflows",
    "helpers",
    "client-sdk-workflow-test-helpers-load-only-data-and-workflows",
    "test/helpers/workflows loads only the data and workflow tiers and their helpers at run time.",
  ],
];

const clientSdkTestTierRules: ForbiddenRules = testTierSpecs.map(
  ([tier, scope, name, comment]) =>
    forbidRule(
      name,
      { path: tierRoots[tier][scope] },
      {
        path: [sdkSourceRoot, sdkHelperRoot],
        pathNot: [...tierRoots[tier].allowed],
        dependencyTypesNot: ["type-only"],
      },
      comment,
    ),
);

const clientSdkLayerRules: ForbiddenRules = (
  [
    [
      "client-sdk-does-not-depend-on-app",
      sdkSourceRoot,
      packageSourceRoot.app,
      "The client SDK is the lower-level runtime package and must not import application implementation code.",
    ],
    [
      "client-sdk-data-does-not-depend-on-upper-layers",
      clientSdkLayer.data,
      [
        clientSdkLayer.client,
        clientSdkLayer.stores,
        clientSdkLayer.sync,
        clientSdkLayer.workflows,
      ],
      "SDK data modules are low-level stores, contracts, and layer-neutral helpers; they must not depend on client, store, reconciliation, or workflow modules.",
    ],
    [
      "client-sdk-workflows-do-not-depend-on-stores-or-client-facade",
      clientSdkLayer.workflows,
      [clientSdkLayer.client, clientSdkLayer.stores, clientSdkLayer.sync],
      "SDK workflows own domain orchestration below stores, background reconciliation, and the high-level client facade.",
    ],
    [
      "client-sdk-stores-use-workflow-facades-not-data-internals",
      clientSdkLayer.stores,
      clientSdkLayer.dataInternals,
      "SDK stores should compose public workflow facades instead of importing low-level persistence, SQLite, blob, contact, or sync internals directly.",
    ],
    [
      "client-sdk-stores-sit-below-reconciliation-and-client",
      clientSdkLayer.stores,
      [clientSdkLayer.client, clientSdkLayer.sync],
      "SDK stores are headless state that background reconciliation (sync/) and the client facade compose; a store must not reach back up into either.",
    ],
  ] as const
).map(([name, fromPath, toPath, comment]) =>
  forbidRule(
    name,
    { path: fromPath, pathNot: testFiles },
    { path: typeof toPath === "string" ? toPath : [...toPath] },
    comment,
  ),
);

export const clientSdkDependencyRules: ForbiddenRules = [
  ...clientSdkLayerRules,
  forbidRule(
    "client-sdk-reconciliation-is-entered-through-its-index",
    {
      path: sdkSourceRoot,
      pathNot: [testFiles, clientSdkLayer.reconciliation],
    },
    {
      path: clientSdkLayer.reconciliation,
      pathNot: `${clientSdkLayer.reconciliation}index\\.ts$`,
    },
    "Code outside sync/reconciliation uses it only through its index, so the reconciler's internals can change without touching its callers.",
  ),
  forbidRule(
    "client-sdk-reconciliation-gets-runtime-from-its-host",
    { path: clientSdkLayer.reconciliation, pathNot: testSupportFiles },
    {
      path: [
        clientSdkLayer.client,
        clientSdkLayer.stores,
        clientSdkLayer.syncCoordinator,
        clientSdkLayer.workflows,
      ],
      dependencyTypesNot: ["type-only"],
    },
    "The reconciler receives its sync lane, clock, and every store or workflow operation through ReconciliationHost. It may import their types, but no client, store, workflow, or sync coordinator code.",
  ),
  ...clientSdkTestTierRules,
];
