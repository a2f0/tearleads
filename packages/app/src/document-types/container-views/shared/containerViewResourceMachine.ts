type ResourceIdentity = { request: object; identity: object };
export type ContainerViewResource<T> = ResourceIdentity &
  (
    | { status: "loading" }
    | { status: "ready" | "refreshing"; value: T }
    | { status: "failed"; error: string }
  );
export type ContainerViewResourceEvent<T> =
  | ({ type: "start" } & ResourceIdentity)
  | { type: "loaded"; request: object; value: T }
  | { type: "failed"; request: object; error: string };

export function transitionContainerViewResource<T>(
  state: ContainerViewResource<T>,
  event: ContainerViewResourceEvent<T>,
): ContainerViewResource<T> {
  if (event.type === "start") {
    if (
      state.identity === event.identity &&
      (state.status === "ready" || state.status === "refreshing")
    ) {
      return {
        status: "refreshing",
        request: event.request,
        identity: event.identity,
        value: state.value,
      };
    }
    return {
      status: "loading",
      request: event.request,
      identity: event.identity,
    };
  }
  if (
    (state.status !== "loading" && state.status !== "refreshing") ||
    state.request !== event.request
  )
    return state;
  switch (event.type) {
    case "loaded":
      return {
        status: "ready",
        request: event.request,
        identity: state.identity,
        value: event.value,
      };
    case "failed":
      return {
        status: "failed",
        request: event.request,
        identity: state.identity,
        error: event.error,
      };
  }
}

/** What was last loaded, also while it refreshes; undefined when nothing was. */
export function containerViewValue<T>(
  resource: ContainerViewResource<T>,
): T | undefined {
  return resource.status === "ready" || resource.status === "refreshing"
    ? resource.value
    : undefined;
}
