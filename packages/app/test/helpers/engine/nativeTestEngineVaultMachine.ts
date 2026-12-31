/**
 * The lifecycle of one test engine vault. `Host` is the handle of the engine
 * that holds it, which tags every event so a client that closes late, or
 * twice, cannot move a vault another client has since opened.
 */
export type VaultLifecycle<Host> =
  /** No engine holds the vault, and one may open it. */
  | { readonly status: "idle" }
  | { readonly host: Host; readonly status: "open" }
  /** The engine's client has started closing; `closed` settles when it has. */
  | {
      readonly closed: Promise<void>;
      readonly host: Host;
      readonly status: "closing";
    }
  /** An in-memory vault whose engine closed, taking the database with it. */
  | { readonly status: "spent" }
  | { readonly status: "destroyed" };

export type VaultEvent<Host> =
  | { readonly host: Host; readonly type: "engineOpened" }
  | {
      readonly closed: Promise<void>;
      readonly host: Host;
      readonly type: "closeStarted";
    }
  | { readonly host: Host; readonly type: "engineClosed" }
  | { readonly type: "destroyed" };

/** `reopenable` is whether the vault is a file, which outlives its engine. */
export function transitionVault<Host>(
  state: VaultLifecycle<Host>,
  event: VaultEvent<Host>,
  reopenable: boolean,
): VaultLifecycle<Host> {
  if (state.status === "destroyed") {
    return state;
  }
  switch (event.type) {
    case "destroyed":
      return { status: "destroyed" };
    case "engineOpened":
      return state.status === "idle"
        ? { host: event.host, status: "open" }
        : state;
    case "closeStarted":
      return state.status === "open" && state.host === event.host
        ? { closed: event.closed, host: state.host, status: "closing" }
        : state;
    case "engineClosed":
      return (state.status === "open" || state.status === "closing") &&
        state.host === event.host
        ? { status: reopenable ? "idle" : "spent" }
        : state;
  }
}

/** Why a vault in this state cannot open an engine; null when it can. */
export function vaultOpenRefusal<Host>(
  state: VaultLifecycle<Host>,
): "destroyed" | "held" | "spent" | null {
  switch (state.status) {
    case "idle":
      return null;
    case "open":
    case "closing":
      return "held";
    case "spent":
    case "destroyed":
      return state.status;
  }
}
