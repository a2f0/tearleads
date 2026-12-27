export type IdentityManagerView =
  | "menu"
  | "general"
  | "recovery-key"
  | "pin-lock"
  | "two-factor"
  | "devices"
  | "active-sessions"
  | "local-data"
  | "delete-account";

export function parseIdentityManagerRouteSegments(
  pathSegments: ReadonlyArray<string>,
): IdentityManagerView {
  const [view] = pathSegments;

  if (
    view === "general" ||
    view === "recovery-key" ||
    view === "pin-lock" ||
    view === "two-factor" ||
    view === "devices" ||
    view === "active-sessions" ||
    view === "local-data" ||
    view === "delete-account"
  ) {
    return view;
  }

  return "menu";
}

export function formatIdentityManagerRouteSegments(
  view: IdentityManagerView,
): ReadonlyArray<string> {
  return view === "menu" ? [] : [view];
}
