/**
 * One root lookup that loads on mount and on refresh. A refresh keeps the
 * previous data on screen while it loads, and a failure keeps it beside the
 * error, so a transient failure does not blank a page the operator is reading.
 */
export type RootRequestState<Data> =
  | { readonly status: "loading"; readonly data: Data | null }
  | { readonly status: "loaded"; readonly data: Data }
  | {
      readonly status: "failed";
      readonly data: Data | null;
      readonly message: string;
    };

export type RootRequestEvent<Data> =
  | { readonly type: "requested" }
  | { readonly type: "succeeded"; readonly data: Data }
  | { readonly type: "failed"; readonly message: string };

export const INITIAL_ROOT_REQUEST_STATE: RootRequestState<never> = {
  data: null,
  status: "loading",
};

export function rootRequestTransition<Data>(
  state: RootRequestState<Data>,
  event: RootRequestEvent<Data>,
): RootRequestState<Data> {
  switch (event.type) {
    case "requested":
      return { data: state.data, status: "loading" };
    case "succeeded":
      return { data: event.data, status: "loaded" };
    case "failed":
      return { data: state.data, message: event.message, status: "failed" };
  }
}
