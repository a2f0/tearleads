const IDENTITY_MANAGER_SECTIONS = [
  "general",
  "recovery-key",
  "pin-lock",
  "two-factor",
  "devices",
  "active-sessions",
  "local-data",
  "delete-account",
] as const;

export type IdentityManagerSection = (typeof IDENTITY_MANAGER_SECTIONS)[number];
export type IdentityManagerView = "menu" | IdentityManagerSection;
export type RecoveryKeyTab = "backup" | "recovery";

/** What Identity Manager shows: its menu, or a section and what is open in it. */
export type IdentityManagerRoute =
  | {
      readonly view: Exclude<
        IdentityManagerView,
        "active-sessions" | "recovery-key"
      >;
    }
  | { readonly sessionId: string | null; readonly view: "active-sessions" }
  | { readonly tab: RecoveryKeyTab; readonly view: "recovery-key" };

export const DEFAULT_IDENTITY_MANAGER_ROUTE: IdentityManagerRoute = {
  view: "menu",
};

/** A section with nothing open in it. */
export function identityManagerSectionRoute(
  view: IdentityManagerView,
): IdentityManagerRoute {
  switch (view) {
    case "active-sessions":
      return { sessionId: null, view };
    case "recovery-key":
      return { tab: "backup", view };
    default:
      return { view };
  }
}

export function parseIdentityManagerRouteSegments(
  pathSegments: ReadonlyArray<string>,
): IdentityManagerRoute {
  const [first, second] = pathSegments;
  const view = IDENTITY_MANAGER_SECTIONS.find((section) => section === first);
  if (!view) {
    return DEFAULT_IDENTITY_MANAGER_ROUTE;
  }
  switch (view) {
    case "active-sessions":
      return { sessionId: second || null, view };
    case "recovery-key":
      return { tab: second === "recovery" ? "recovery" : "backup", view };
    default:
      return { view };
  }
}

export function formatIdentityManagerRouteSegments(
  route: IdentityManagerRoute,
): ReadonlyArray<string> {
  switch (route.view) {
    case "menu":
      return [];
    case "active-sessions":
      return route.sessionId === null
        ? [route.view]
        : [route.view, route.sessionId];
    case "recovery-key":
      // The first tab is what the section opens on, so its path stays short.
      return route.tab === "backup" ? [route.view] : [route.view, route.tab];
    default:
      return [route.view];
  }
}
