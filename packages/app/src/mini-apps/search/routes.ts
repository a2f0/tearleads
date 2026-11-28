export type SearchRoute =
  | { readonly kind: "global" }
  | { readonly containerId: string; readonly kind: "folder" };

const DEFAULT_SEARCH_ROUTE: SearchRoute = { kind: "global" };

export function parseSearchRouteSegments(
  segments: ReadonlyArray<string>,
): SearchRoute {
  const [first, second] = segments;
  if (first === "containers" && second) {
    return { containerId: second, kind: "folder" };
  }
  return DEFAULT_SEARCH_ROUTE;
}

export function formatSearchRouteSegments(
  route: SearchRoute,
): ReadonlyArray<string> {
  if (route.kind === "folder") {
    return ["containers", route.containerId];
  }
  return [];
}
