import type {
  UserDeviceDescriptor,
  UserDeviceSummary,
} from "@tearleads/client-sdk";
import { formatShortDisplayId } from "@tearleads/client-sdk/engine-workflows";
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
import { DeviceDescriptorFields } from "../../../components/identity/device-descriptor/DeviceDescriptorFields";
import {
  type DeviceDescriptorDraft,
  descriptorFromDraft,
  deviceDescriptorDraftProblem,
  draftFromDescriptor,
  formatDeviceDescriptor,
} from "../../../components/identity/device-descriptor/deviceDescriptorText";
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
import {
  createInitialDevicesState,
  type DeviceRowEdit,
  type DevicesEvent,
  type DevicesMutationState,
  deviceRowEdit,
  isDevicesMutationBusy,
  transitionDevicesState,
} from "./devicesState";
import { useDevicesSectionActions } from "./useDevicesSectionActions";
import "./IdentityManagerDevices.css";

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
              {device.label ??
                `Device ${formatShortDisplayId(device.deviceId)}`}
            </strong>{" "}
            ({formatShortDisplayId(device.deviceId)}) from your account?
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
  current,
  draft,
  onCancel,
  onDraftChange,
  onSubmit,
  renaming,
}: {
  /** The device's label now; saving it unchanged would only add a chain version. */
  readonly current: string | null;
  readonly draft: string;
  readonly onCancel: () => void;
  readonly onDraftChange: (draft: string) => void;
  readonly onSubmit: () => void;
  readonly renaming: boolean;
}) {
  const canSave = (draft.trim() || null) !== current;
  return (
    <form
      className="identity-manager-device-rename-form"
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (canSave && !renaming) onSubmit();
      }}
    >
      <MiniAppInput
        aria-label="Device name"
        disabled={renaming}
        maxLength={128}
        onChange={(event) => onDraftChange(event.target.value)}
        placeholder="Enter device name"
        value={draft}
      />
      <MiniAppButton disabled={!canSave} loading={renaming} type="submit">
        {renaming ? "Saving..." : "Save"}
      </MiniAppButton>
      <MiniAppButton disabled={renaming} onClick={onCancel} type="button">
        Cancel
      </MiniAppButton>
    </form>
  );
}

function sameDescriptor(
  a: UserDeviceDescriptor | null,
  b: UserDeviceDescriptor | null,
): boolean {
  return a?.platform === b?.platform && a?.os === b?.os;
}

function DeviceDescriptorForm({
  current,
  draft,
  onCancel,
  onDraftChange,
  onSubmit,
  saving,
}: {
  /** What the device's descriptor is now; saving it unchanged would only add a chain version. */
  readonly current: UserDeviceDescriptor | null;
  readonly draft: DeviceDescriptorDraft;
  readonly onCancel: () => void;
  readonly onDraftChange: (draft: DeviceDescriptorDraft) => void;
  readonly onSubmit: () => void;
  readonly saving: boolean;
}) {
  const problem = deviceDescriptorDraftProblem(draft);
  const canSave =
    problem === null && !sameDescriptor(descriptorFromDraft(draft), current);
  return (
    <form
      className="identity-manager-device-descriptor-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave && !saving) onSubmit();
      }}
    >
      <DeviceDescriptorFields
        disabled={saving}
        draft={draft}
        note="Correct what this device is, or choose Not specified to clear it."
        onChange={onDraftChange}
        problem={problem}
      />
      <MiniAppActions>
        <MiniAppButton disabled={!canSave} loading={saving} type="submit">
          {saving ? "Saving..." : "Save"}
        </MiniAppButton>
        <MiniAppButton disabled={saving} onClick={onCancel} type="button">
          Cancel
        </MiniAppButton>
      </MiniAppActions>
    </form>
  );
}

function DeviceRowActions({
  device,
  disabled,
  dispatch,
  edit,
}: {
  readonly device: UserDeviceSummary;
  readonly disabled: boolean;
  readonly dispatch: Dispatch<DevicesEvent>;
  readonly edit: DeviceRowEdit | null;
}) {
  // An open editor hides the button that opened it; one saving keeps it shown.
  const editingField = edit !== null && !edit.saving ? edit.field : null;
  return (
    <MiniAppActions>
      {editingField !== "label" && (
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
      {editingField !== "descriptor" && (
        <MiniAppButton
          disabled={disabled}
          onClick={() =>
            dispatch({
              deviceId: device.deviceId,
              initialDraft: draftFromDescriptor(device.descriptor),
              type: "start-describe",
            })
          }
          type="button"
        >
          Edit platform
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
  );
}

function DeviceListItem({
  device,
  disabled,
  dispatch,
  mutation,
}: {
  readonly device: UserDeviceSummary;
  readonly disabled: boolean;
  readonly dispatch: Dispatch<DevicesEvent>;
  readonly mutation: DevicesMutationState | null;
}) {
  const edit = deviceRowEdit(mutation, device.deviceId);
  const cancel = () => dispatch({ type: "cancel-mutation" });

  return (
    <li className="identity-manager-device-card">
      <div className="identity-manager-device-header">
        <div className="identity-manager-device-title">
          <span>
            {device.label ?? `Device ${formatShortDisplayId(device.deviceId)}`}
          </span>
          {device.isThisInstall && (
            <span className="identity-manager-device-badge">This device</span>
          )}
        </div>
        <DeviceRowActions
          device={device}
          disabled={disabled}
          dispatch={dispatch}
          edit={edit}
        />
      </div>
      {device.descriptor && (
        <div className="identity-manager-device-meta">
          {formatDeviceDescriptor(device.descriptor)}
        </div>
      )}
      <div className="identity-manager-device-meta">
        ID: {formatShortDisplayId(device.deviceId)} · Added{" "}
        {formatAddedAt(device.addedAt)}
      </div>
      {edit?.field === "label" && (
        <DeviceRenameForm
          current={device.label}
          draft={edit.draft}
          onCancel={cancel}
          onDraftChange={(next) =>
            dispatch({ draft: next, type: "change-draft" })
          }
          onSubmit={() =>
            dispatch({
              request: Symbol("rename-device"),
              type: "submit-rename",
            })
          }
          renaming={edit.saving}
        />
      )}
      {edit?.field === "descriptor" && (
        <DeviceDescriptorForm
          current={device.descriptor}
          draft={edit.draft}
          onCancel={cancel}
          onDraftChange={(next) =>
            dispatch({ draft: next, type: "change-descriptor-draft" })
          }
          onSubmit={() =>
            dispatch({
              request: Symbol("update-device-descriptor"),
              type: "submit-describe",
            })
          }
          saving={edit.saving}
        />
      )}
    </li>
  );
}

export function IdentityManagerDevicesSection() {
  const [state, dispatch] = useReducer(
    transitionDevicesState,
    undefined,
    createInitialDevicesState,
  );
  const [pairDialogOpen, setPairDialogOpen] = useState(false);
  const mutation = state.status === "ready" ? state.mutation : null;
  const { refreshDevices, scope } = useDevicesSectionActions(
    mutation,
    dispatch,
  );

  useEffect(() => {
    void scope;
    dispatch({ type: "scope-reset" });
    void refreshDevices();
  }, [refreshDevices, scope]);

  const mutating = mutation !== null && isDevicesMutationBusy(mutation);
  const rowDisabled = state.status !== "ready" || mutation?.status !== "idle";

  return (
    <MiniAppSection className="identity-manager-devices">
      <MiniAppSectionHeading>
        <h2>Devices</h2>
        <MiniAppActions>
          <MiniAppButton
            disabled={mutating}
            loading={state.status === "loading"}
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
      {state.error && (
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
            onConfirm={() =>
              dispatch({
                request: Symbol("remove-device"),
                type: "confirm-remove",
              })
            }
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
