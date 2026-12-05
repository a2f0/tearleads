import type {
  RemoveUserDeviceOutcome,
  RenameUserDeviceOutcome,
  UserDeviceSummary,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useReducer,
  useRef,
  useState,
} from "react";
import { formatDeviceDescriptor } from "../../../components/identity/device-descriptor/deviceDescriptorText";
import { ApproveDevicePairingDialog } from "../../../components/identity/device-pairing/ApproveDevicePairingDialog";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppInput,
  MiniAppModalBackdrop,
  MiniAppModalForm,
  MiniAppModalPanel,
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
  useModalEscapeAndFocusRestore,
} from "../../../components/mini-app/MiniAppLayout";
import { useLog } from "../../../providers/logging/LogProvider";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import {
  createInitialDevicesState,
  type DevicesEvent,
  type DevicesMutationState,
  transitionDevicesState,
} from "./devicesState";
import "./IdentityManagerDevices.css";

function shortDeviceId(deviceId: string): string {
  return deviceId.slice(0, 8);
}

function formatAddedAt(addedAt: string): string {
  const parsed = Date.parse(addedAt);
  if (!Number.isFinite(parsed)) return addedAt;
  return new Date(parsed).toLocaleString();
}

function RemoveDeviceConfirmationDialog({
  busy,
  device,
  onCancel,
  onConfirm,
}: {
  readonly busy: boolean;
  readonly device: UserDeviceSummary;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const handleEscape = useCallback(() => {
    if (!busy) onCancel();
  }, [busy, onCancel]);
  useModalEscapeAndFocusRestore(handleEscape, cancelRef);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!busy) onConfirm();
  };

  return (
    <MiniAppModalBackdrop layer="raised" role="presentation">
      <MiniAppModalPanel
        aria-labelledby={titleId}
        aria-modal="true"
        role="dialog"
      >
        <MiniAppModalForm onSubmit={handleSubmit}>
          <h2 id={titleId}>
            {device.isThisInstall ? "Remove this device" : "Remove device"}
          </h2>
          <p>
            Remove{" "}
            <strong>
              {device.label ?? `Device ${shortDeviceId(device.deviceId)}`}
            </strong>{" "}
            ({shortDeviceId(device.deviceId)}) from your account?
          </p>
          {device.isThisInstall ? (
            <MiniAppStatus tone="error">
              This is the device you are currently using. Removing it will
              immediately sign out this install and prevent it from decrypting
              future changes.
            </MiniAppStatus>
          ) : (
            <MiniAppStatus>
              Its active sessions will end immediately and your encryption key
              epoch will rotate so it cannot decrypt new data.
            </MiniAppStatus>
          )}
          <MiniAppActions>
            <MiniAppButton
              disabled={busy}
              onClick={onCancel}
              ref={cancelRef}
              type="button"
            >
              Cancel
            </MiniAppButton>
            <MiniAppButton loading={busy} type="submit" variant="danger">
              {busy ? "Removing..." : "Remove Device"}
            </MiniAppButton>
          </MiniAppActions>
        </MiniAppModalForm>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

function DeviceRenameForm({
  draft,
  onCancel,
  onDraftChange,
  onSubmit,
  renaming,
}: {
  readonly draft: string;
  readonly onCancel: () => void;
  readonly onDraftChange: (draft: string) => void;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  readonly renaming: boolean;
}) {
  return (
    <form className="identity-manager-device-rename-form" onSubmit={onSubmit}>
      <MiniAppInput
        aria-label="Device name"
        disabled={renaming}
        maxLength={128}
        onChange={(event) => onDraftChange(event.target.value)}
        placeholder="Enter device name"
        value={draft}
      />
      <MiniAppButton loading={renaming} type="submit">
        {renaming ? "Saving..." : "Save"}
      </MiniAppButton>
      <MiniAppButton disabled={renaming} onClick={onCancel} type="button">
        Cancel
      </MiniAppButton>
    </form>
  );
}

function DeviceListItem({
  device,
  disabled,
  dispatch,
  mutation,
  onRenameSubmit,
}: {
  readonly device: UserDeviceSummary;
  readonly disabled: boolean;
  readonly dispatch: Dispatch<DevicesEvent>;
  readonly mutation: DevicesMutationState | null;
  readonly onRenameSubmit: (
    event: FormEvent<HTMLFormElement>,
    deviceId: string,
    draft: string,
  ) => void;
}) {
  const editingThis =
    mutation?.status === "editing-label" &&
    mutation.deviceId === device.deviceId;
  const renamingThis =
    mutation?.status === "renaming" && mutation.deviceId === device.deviceId;
  const draft = editingThis || renamingThis ? mutation.draft : "";

  return (
    <li className="identity-manager-device-card">
      <div className="identity-manager-device-header">
        <div className="identity-manager-device-title">
          <span>
            {device.label ?? `Device ${shortDeviceId(device.deviceId)}`}
          </span>
          {device.isThisInstall && (
            <span className="identity-manager-device-badge">This device</span>
          )}
        </div>
        <MiniAppActions>
          {!editingThis && (
            <MiniAppButton
              disabled={disabled}
              onClick={() =>
                dispatch({
                  deviceId: device.deviceId,
                  initialLabel: device.label ?? "",
                  type: "start-rename",
                })
              }
              type="button"
            >
              Rename
            </MiniAppButton>
          )}
          <MiniAppButton
            disabled={disabled}
            onClick={() => dispatch({ device, type: "request-remove" })}
            type="button"
            variant="danger"
          >
            Remove
          </MiniAppButton>
        </MiniAppActions>
      </div>
      {device.descriptor && (
        <div className="identity-manager-device-meta">
          {formatDeviceDescriptor(device.descriptor)}
        </div>
      )}
      <div className="identity-manager-device-meta">
        ID: {shortDeviceId(device.deviceId)} · Added{" "}
        {formatAddedAt(device.addedAt)}
      </div>
      {(editingThis || renamingThis) && (
        <DeviceRenameForm
          draft={draft}
          onCancel={() => dispatch({ type: "cancel-mutation" })}
          onDraftChange={(next) =>
            dispatch({ draft: next, type: "change-draft" })
          }
          onSubmit={(event) => onRenameSubmit(event, device.deviceId, draft)}
          renaming={renamingThis}
        />
      )}
    </li>
  );
}

function renameOutcomeError(
  outcome: Exclude<RenameUserDeviceOutcome, { readonly status: "renamed" }>,
): string {
  return outcome.status === "not_active"
    ? "That device is no longer active."
    : `Could not rename device: ${outcome.reason}`;
}

function removeOutcomeError(
  outcome: Exclude<RemoveUserDeviceOutcome, { readonly status: "removed" }>,
): string {
  return outcome.status === "not_active"
    ? "That device was already removed."
    : `Could not remove device: ${outcome.reason}`;
}

function errorMessageOr(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function useDevicesSectionActions(dispatch: Dispatch<DevicesEvent>) {
  const tearleads = useTearleads();
  const scope = useTearleadsRuntime().state.domainScope;
  const { log, logError } = useLog();

  const refreshDevices = useCallback(async () => {
    if (tearleads.domainScope !== scope) return;
    const request = Symbol("list-devices");
    dispatch({ request, type: "load" });
    try {
      const devices = await tearleads.devices.list();
      if (tearleads.domainScope !== scope) return;
      dispatch({ devices, request, type: "loaded" });
    } catch (error: unknown) {
      if (tearleads.domainScope !== scope) return;
      logError("Failed to load devices", error);
      dispatch({
        message: "Could not load account devices.",
        request,
        type: "load-failed",
      });
    }
  }, [dispatch, logError, scope, tearleads]);

  const renameDevice = useCallback(
    async (deviceId: string, draft: string) => {
      const request = Symbol("rename-device");
      dispatch({ request, type: "submit-rename" });
      try {
        const outcome = await tearleads.devices.rename(
          deviceId,
          draft.trim() || null,
        );
        if (tearleads.domainScope !== scope) return;
        if (outcome.status === "renamed") {
          log("Device renamed");
          dispatch({ error: null, request, type: "rename-finished" });
          await refreshDevices();
          return;
        }
        dispatch({
          error: renameOutcomeError(outcome),
          request,
          type: "rename-finished",
        });
      } catch (error: unknown) {
        if (tearleads.domainScope !== scope) return;
        logError("Failed to rename device", error);
        dispatch({
          error: errorMessageOr(error, "Could not rename device."),
          request,
          type: "rename-finished",
        });
      }
    },
    [dispatch, log, logError, refreshDevices, scope, tearleads],
  );

  const removeDevice = useCallback(
    async (device: UserDeviceSummary) => {
      const request = Symbol("remove-device");
      dispatch({ request, type: "confirm-remove" });
      try {
        const outcome = await tearleads.devices.remove(device.deviceId);
        if (tearleads.domainScope !== scope) return;
        if (outcome.status === "removed") {
          log("Device removed");
          dispatch({ error: null, request, type: "remove-finished" });
          if (!outcome.thisInstall) await refreshDevices();
          return;
        }
        dispatch({
          error: removeOutcomeError(outcome),
          request,
          type: "remove-finished",
        });
      } catch (error: unknown) {
        if (tearleads.domainScope !== scope) return;
        logError("Failed to remove device", error);
        dispatch({
          error: errorMessageOr(error, "Could not remove device."),
          request,
          type: "remove-finished",
        });
      }
    },
    [dispatch, log, logError, refreshDevices, scope, tearleads],
  );

  return { refreshDevices, removeDevice, renameDevice, scope };
}

export function IdentityManagerDevicesSection() {
  const [state, dispatch] = useReducer(
    transitionDevicesState,
    undefined,
    createInitialDevicesState,
  );
  const [pairDialogOpen, setPairDialogOpen] = useState(false);
  const { refreshDevices, removeDevice, renameDevice, scope } =
    useDevicesSectionActions(dispatch);

  useEffect(() => {
    void scope;
    dispatch({ type: "scope-reset" });
    void refreshDevices();
  }, [refreshDevices, scope]);

  const mutation = state.status === "ready" ? state.mutation : null;
  const mutating =
    mutation?.status === "renaming" || mutation?.status === "removing";
  const rowDisabled = state.status !== "ready" || mutation?.status !== "idle";

  return (
    <MiniAppSection className="identity-manager-devices">
      <MiniAppSectionHeading>
        <h2>Devices</h2>
        <MiniAppActions>
          <MiniAppButton
            disabled={state.status === "loading" || mutating}
            onClick={() => void refreshDevices()}
            type="button"
          >
            Refresh
          </MiniAppButton>
          <MiniAppButton
            disabled={rowDisabled}
            onClick={() => setPairDialogOpen(true)}
            type="button"
          >
            Pair a new device
          </MiniAppButton>
        </MiniAppActions>
      </MiniAppSectionHeading>
      {state.status === "ready" && state.error && (
        <MiniAppStatus role="alert" tone="error">
          {state.error}
        </MiniAppStatus>
      )}
      {state.status === "loading" && state.devices.length === 0 ? (
        <MiniAppStatus>Loading devices...</MiniAppStatus>
      ) : state.devices.length === 0 ? (
        <MiniAppStatus>No active devices found.</MiniAppStatus>
      ) : (
        <ul className="identity-manager-devices-list">
          {state.devices.map((device) => (
            <DeviceListItem
              device={device}
              disabled={rowDisabled}
              dispatch={dispatch}
              key={device.deviceId}
              mutation={mutation}
              onRenameSubmit={(event, deviceId, draft) => {
                event.preventDefault();
                void renameDevice(deviceId, draft);
              }}
            />
          ))}
        </ul>
      )}
      {mutation &&
        (mutation.status === "confirming-remove" ||
          mutation.status === "removing") && (
          <RemoveDeviceConfirmationDialog
            busy={mutation.status === "removing"}
            device={mutation.device}
            onCancel={() => dispatch({ type: "cancel-mutation" })}
            onConfirm={() => void removeDevice(mutation.device)}
          />
        )}
      <ApproveDevicePairingDialog
        isOpen={pairDialogOpen}
        onApproved={() => void refreshDevices()}
        onClose={() => setPairDialogOpen(false)}
      />
    </MiniAppSection>
  );
}
