import type { UserDeviceSummary } from "@tearleads/client-sdk";

export type DevicesMutationState =
  | { readonly status: "idle" }
  | {
      readonly status: "editing-label";
      readonly deviceId: string;
      readonly draft: string;
    }
  | {
      readonly status: "renaming";
      readonly deviceId: string;
      readonly draft: string;
      readonly request: symbol;
    }
  | {
      readonly status: "confirming-remove";
      readonly device: UserDeviceSummary;
    }
  | {
      readonly status: "removing";
      readonly device: UserDeviceSummary;
      readonly request: symbol;
    };

export type DevicesListState =
  | {
      readonly status: "loading";
      readonly devices: readonly UserDeviceSummary[];
      readonly request: symbol;
    }
  | {
      readonly status: "ready";
      readonly devices: readonly UserDeviceSummary[];
      readonly error: string | null;
      readonly mutation: DevicesMutationState;
    };

export type DevicesEvent =
  | { readonly type: "scope-reset" }
  | { readonly type: "load"; readonly request: symbol }
  | {
      readonly type: "loaded";
      readonly request: symbol;
      readonly devices: readonly UserDeviceSummary[];
    }
  | {
      readonly type: "load-failed";
      readonly request: symbol;
      readonly message: string;
    }
  | {
      readonly type: "start-rename";
      readonly deviceId: string;
      readonly initialLabel: string;
    }
  | { readonly type: "change-draft"; readonly draft: string }
  | { readonly type: "cancel-mutation" }
  | { readonly type: "submit-rename"; readonly request: symbol }
  | {
      readonly type: "rename-finished";
      readonly request: symbol;
      readonly error: string | null;
    }
  | {
      readonly type: "request-remove";
      readonly device: UserDeviceSummary;
    }
  | { readonly type: "confirm-remove"; readonly request: symbol }
  | {
      readonly type: "remove-finished";
      readonly request: symbol;
      readonly error: string | null;
    };

const INITIAL_LOAD_REQUEST = Symbol("initial-devices-load");

export function createInitialDevicesState(): DevicesListState {
  return {
    devices: [],
    request: INITIAL_LOAD_REQUEST,
    status: "loading",
  };
}

function transitionLoadingState(
  state: Extract<DevicesListState, { readonly status: "loading" }>,
  event: DevicesEvent,
): DevicesListState {
  if (event.type === "loaded" && state.request === event.request) {
    return {
      devices: event.devices,
      error: null,
      mutation: { status: "idle" },
      status: "ready",
    };
  }
  if (event.type === "load-failed" && state.request === event.request) {
    return {
      devices: state.devices,
      error: event.message,
      mutation: { status: "idle" },
      status: "ready",
    };
  }
  return state;
}

function transitionRenameMutation(
  state: Extract<DevicesListState, { readonly status: "ready" }>,
  event: DevicesEvent,
): DevicesListState {
  const { mutation } = state;
  if (event.type === "start-rename" && mutation.status === "idle") {
    return {
      ...state,
      error: null,
      mutation: {
        deviceId: event.deviceId,
        draft: event.initialLabel,
        status: "editing-label",
      },
    };
  }
  if (event.type === "change-draft" && mutation.status === "editing-label") {
    return { ...state, mutation: { ...mutation, draft: event.draft } };
  }
  if (event.type === "submit-rename" && mutation.status === "editing-label") {
    return {
      ...state,
      error: null,
      mutation: {
        deviceId: mutation.deviceId,
        draft: mutation.draft,
        request: event.request,
        status: "renaming",
      },
    };
  }
  if (
    event.type === "rename-finished" &&
    mutation.status === "renaming" &&
    mutation.request === event.request
  ) {
    return { ...state, error: event.error, mutation: { status: "idle" } };
  }
  return state;
}

function transitionRemoveMutation(
  state: Extract<DevicesListState, { readonly status: "ready" }>,
  event: DevicesEvent,
): DevicesListState {
  const { mutation } = state;
  if (event.type === "request-remove" && mutation.status === "idle") {
    return {
      ...state,
      error: null,
      mutation: { device: event.device, status: "confirming-remove" },
    };
  }
  if (
    event.type === "confirm-remove" &&
    mutation.status === "confirming-remove"
  ) {
    return {
      ...state,
      error: null,
      mutation: {
        device: mutation.device,
        request: event.request,
        status: "removing",
      },
    };
  }
  if (
    event.type === "remove-finished" &&
    mutation.status === "removing" &&
    mutation.request === event.request
  ) {
    return { ...state, error: event.error, mutation: { status: "idle" } };
  }
  return state;
}

export function transitionDevicesState(
  state: DevicesListState,
  event: DevicesEvent,
): DevicesListState {
  if (event.type === "scope-reset") {
    return createInitialDevicesState();
  }
  if (event.type === "load") {
    if (
      state.status === "ready" &&
      (state.mutation.status === "renaming" ||
        state.mutation.status === "removing")
    ) {
      return state;
    }
    return {
      devices: state.devices,
      request: event.request,
      status: "loading",
    };
  }
  if (state.status === "loading") return transitionLoadingState(state, event);
  if (event.type === "cancel-mutation") {
    const busy =
      state.mutation.status === "renaming" ||
      state.mutation.status === "removing";
    return busy
      ? state
      : { ...state, error: null, mutation: { status: "idle" } };
  }
  const afterRename = transitionRenameMutation(state, event);
  return afterRename === state
    ? transitionRemoveMutation(state, event)
    : afterRename;
}
