import {
  type ForbiddenRule,
  type ForbiddenRules,
  forbidRule,
  packageSourceRoot,
  testFilePattern,
} from "./dependencySourceRoots";

const appSourceRoot = packageSourceRoot.app;
const testFiles = testFilePattern.source;

function appPath(subpath: string): string {
  return `${appSourceRoot}${subpath}`;
}

type AppRuleEntry =
  | readonly ["prod", name: string, from: string, to: string, comment: string]
  | readonly [
      "manifest",
      name: string,
      manifest: string,
      allowedChild: string,
      comment: string,
    ]
  | readonly ["cross", name: string, directory: string, comment: string]
  | readonly [
      "onlyShell",
      name: string,
      excludedSubpath: string,
      toSubpath: string,
      comment: string,
    ]
  | readonly ["custom", ForbiddenRule];

const appRuleEntries: readonly AppRuleEntry[] = [
  [
    "prod",
    "app-shared-components-stay-below-the-shell",
    "components/",
    "shell/",
    "components/ is reusable presentation that the shells (shell/layout, shell/pane) compose. A component that needs something from a shell takes it through a context the shell provides, like components/mini-app/overlays/RoutedPaneOverlayHost.tsx.",
  ],
  [
    "custom",
    forbidRule(
      "app-shared-components-load-no-mini-app",
      { path: appPath("components/"), pathNot: testFiles },
      {
        path: appPath("mini-apps/"),
        pathNot: appPath("mini-apps/types\\.ts$"),
      },
      "components/ sits below the mini-apps and may use only the platform's types (mini-apps/types.ts). Anything that names or loads a specific mini-app belongs in the shell or the app itself.",
    ),
  ],
  [
    "manifest",
    "app-mini-app-catalog-imports-no-mini-app",
    "catalog",
    "icon\\.tsx?",
    "mini-apps/catalog.ts holds titles, icons, and menu order so chrome that only labels or lists apps does not load them. It may import an app's icon module, never its implementation; components belong in mini-apps/registry.ts.",
  ],
  [
    "manifest",
    "app-mini-app-types-imports-only-messages",
    "types",
    "messages\\.ts",
    "mini-apps/types.ts defines MiniAppId and unions each app's messages.ts for the bus. It must not import any mini-app implementation or shared UI.",
  ],
  [
    "onlyShell",
    "app-only-the-shell-loads-mini-app-registry",
    "shell/",
    "mini-apps/registry\\.ts$",
    "mini-apps/registry.ts loads every mini-app component. Only the shells (shell/layout, shell/pane) may import it; other code should use mini-apps/types.ts, mini-apps/catalog.ts, or mini-apps/shared/.",
  ],
  [
    "prod",
    "app-mini-apps-shared-imports-no-root-manifests",
    "mini-apps/shared/",
    "mini-apps/(?:catalog|registry)\\.ts$",
    "mini-apps/shared/ holds reusable cross-mini-app building blocks. It may use mini-apps/types.ts and other mini-apps/shared/ modules, never mini-apps/catalog.ts or mini-apps/registry.ts.",
  ],
  [
    "custom",
    forbidRule(
      "app-mini-app-messages-are-leaf-contracts",
      { path: appPath("mini-apps/[^/]+/messages\\.ts$") },
      { path: "^packages/" },
      "Each mini-app's messages.ts declares the bus messages it accepts. mini-apps/types.ts unions them for the bus, so they must stay import-free type contracts rather than pull an app's implementation into the bus.",
    ),
  ],
  [
    "prod",
    "app-document-types-do-not-import-mini-apps",
    "document-types/",
    "mini-apps/",
    "Document types are shared building blocks for mini-apps; mini-apps should import from document-types, not the reverse. Lift shared UI down into document-types/ and have the mini-app consume it.",
  ],
  [
    "cross",
    "app-mini-apps-do-not-cross-import",
    "mini-apps",
    "A mini-app must not reach into another mini-app's internals. Lift the shared building block into mini-apps/shared/ or hand data across the mini-app bus. The `$1` back-reference allows same-app and mini-apps/shared/ imports; shared/ may only import shared/, never a product mini-app.",
  ],
  [
    "prod",
    "app-mini-apps-do-not-import-tray-apps",
    "mini-apps/",
    "tray-apps/",
    "Mini-apps and tray apps are separate kinds of app: neither imports the other. Lift code both need into a lower layer they share (components/ for UI, stores/ for state machines, providers/, navigation/, or utils/). A mini-app reaches the tray only through the user's switches in Settings.",
  ],
  [
    "prod",
    "app-tray-apps-do-not-import-mini-apps",
    "tray-apps/",
    "mini-apps/",
    "Mini-apps and tray apps are separate kinds of app: neither imports the other, not even mini-apps/types.ts. Lift code both need into a lower layer they share (components/ for UI, stores/ for state machines, providers/, navigation/, or utils/), and open a mini-app by id through navigation/AppNavigationProvider.",
  ],
  [
    "cross",
    "app-tray-apps-do-not-cross-import",
    "tray-apps",
    "A tray app must not reach into another tray app's internals. Lift the shared building block into tray-apps/shared/. The `$1` back-reference allows same-app and tray-apps/shared/ imports; shared/ may only import shared/, never a tray app. The platform files at the tray-apps/ root (the registry and AppSystemTray) compose the tray apps.",
  ],
  [
    "prod",
    "app-tray-apps-stay-below-the-shell",
    "tray-apps/",
    "shell/",
    "The shells (shell/layout, shell/pane) mount the tray; a tray app does not reach back into them. Take what a tray app needs from a provider, store, or navigation, or from a windowing hook such as useOptionalScreensaver.",
  ],
  [
    "onlyShell",
    "app-only-the-shell-loads-tray-apps",
    "(?:mini-apps|shell|tray-apps)/",
    "tray-apps/",
    "Only the shells mount the system tray (tray-apps/registry.ts and tray-apps/AppSystemTray.tsx). Layers below them (components, providers, stores, navigation, theme, document types) must not load a tray app; mini-apps are covered by app-mini-apps-do-not-import-tray-apps.",
  ],
];

function buildAppRule(entry: AppRuleEntry): ForbiddenRule {
  switch (entry[0]) {
    case "prod":
      return forbidRule(
        entry[1],
        { path: appPath(entry[2]), pathNot: testFiles },
        { path: appPath(entry[3]) },
        entry[4],
      );
    case "manifest":
      return forbidRule(
        entry[1],
        { path: appPath(`mini-apps/${entry[2]}\\.ts$`) },
        {
          path: appPath("mini-apps/[^/]+/"),
          pathNot: appPath(`mini-apps/[^/]+/${entry[3]}$`),
        },
        entry[4],
      );
    case "cross":
      return forbidRule(
        entry[1],
        { path: appPath(`${entry[2]}/([^/]+)/`), pathNot: testFiles },
        {
          path: appPath(`${entry[2]}/[^/]+/`),
          pathNot: [appPath(`${entry[2]}/$1/`), appPath(`${entry[2]}/shared/`)],
        },
        entry[3],
      );
    case "onlyShell":
      return forbidRule(
        entry[1],
        { path: appSourceRoot, pathNot: [testFiles, appPath(entry[2])] },
        { path: appPath(entry[3]) },
        entry[4],
      );
    case "custom":
      return entry[1];
  }
}

export const appDependencyRules: ForbiddenRules =
  appRuleEntries.map(buildAppRule);
