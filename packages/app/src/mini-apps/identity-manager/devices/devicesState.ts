import type { UserDeviceSummary } from "@tearleads/client-sdk";
import type { DeviceDescriptorDraft } from "../../../components/identity/device-descriptor/deviceDescriptorText";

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
      readonly status: "editing-descriptor";
      readonly deviceId: string;
      readonly draft: DeviceDescriptorDraft;
    }
  | {
      readonly status: "saving-descriptor";
      readonly deviceId: string;
      readonly draft: DeviceDescriptorDraft;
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
      readonly type: "start-describe";
      readonly deviceId: string;
      readonly initialDraft: DeviceDescriptorDraft;
    }
  | {
      readonly type: "change-descriptor-draft";
      readonly draft: DeviceDescriptorDraft;
    }
  | { readonly type: "submit-describe"; readonly request: symbol }
  | {
      readonly type: "describe-finished";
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

function transitionDescribeMutation(
  state: Extract<DevicesListState, { readonly status: "ready" }>,
  event: DevicesEvent,
): DevicesListState {
  const { mutation } = state;
  if (event.type === "start-describe" && mutation.status === "idle") {
    return {
      ...state,
      error: null,
      mutation: {
        deviceId: event.deviceId,
        draft: event.initialDraft,
        status: "editing-descriptor",
      },
    };
  }
  if (
    event.type === "change-descriptor-draft" &&
    mutation.status === "editing-descriptor"
  ) {
    return { ...state, mutation: { ...mutation, draft: event.draft } };
  }
  if (
    event.type === "submit-describe" &&
    mutation.status === "editing-descriptor"
  ) {
    return {
      ...state,
      error: null,
      mutation: {
        deviceId: mutation.deviceId,
        draft: mutation.draft,
        request: event.request,
        status: "saving-descriptor",
      },
    };
  }
  if (
    event.type === "describe-finished" &&
    mutation.status === "saving-descriptor" &&
    mutation.request === event.request
  ) {
    return { ...state, error: event.error, mutation: { status: "idle" } };
  }
  return state;
}

/** What a device's row is editing, derived from the one mutation in progress. */
export type DeviceRowEdit =
  | {
      readonly field: "label";
      readonly draft: string;
      readonly saving: boolean;
    }
  | {
      readonly field: "descriptor";
      readonly draft: DeviceDescriptorDraft;
      readonly saving: boolean;
    };

export function deviceRowEdit(
  mutation: DevicesMutationState | null,
  deviceId: string,
): DeviceRowEdit | null {
  switch (mutation?.status) {
    case "editing-label":
    case "renaming":
      return mutation.deviceId === deviceId
        ? {
            draft: mutation.draft,
            field: "label",
            saving: mutation.status === "renaming",
          }
        : null;
    case "editing-descriptor":
    case "saving-descriptor":
      return mutation.deviceId === deviceId
        ? {
            draft: mutation.draft,
            field: "descriptor",
            saving: mutation.status === "saving-descriptor",
          }
        : null;
    default:
      return null;
  }
}

/** Whether a commit is in flight, so the mutation cannot be cancelled or reloaded over. */
export function isDevicesMutationBusy(mutation: DevicesMutationState): boolean {
  return (
    mutation.status === "renaming" ||
    mutation.status === "saving-descriptor" ||
    mutation.status === "removing"
  );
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
    if (state.status === "ready" && isDevicesMutationBusy(state.mutation)) {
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
    return isDevicesMutationBusy(state.mutation)
      ? state
      : { ...state, error: null, mutation: { status: "idle" } };
  }
  for (const transition of [
    transitionRenameMutation,
    transitionDescribeMutation,
    transitionRemoveMutation,
  ]) {
    const next = transition(state, event);
    if (next !== state) return next;
  }
  return state;
}
