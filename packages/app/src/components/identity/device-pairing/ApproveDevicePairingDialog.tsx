import type {
  ApproveDevicePairingOutcome,
  DevicePairingCandidate,
  InspectDevicePairingOutcome,
} from "@tearleads/client-sdk";
import { parseDevicePairingToken } from "@tearleads/crypto";
import {
  type Dispatch,
  type FormEvent,
  type RefObject,
  useCallback,
  useId,
  useReducer,
  useRef,
  useState,
} from "react";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppField,
  MiniAppInput,
  MiniAppModalBackdrop,
  MiniAppModalForm,
  MiniAppModalHighlight,
  type MiniAppModalLayer,
  MiniAppModalPanel,
  MiniAppStatus,
  useModalEscapeAndFocusRestore,
} from "../../mini-app/MiniAppLayout";
import { QrScanControl, type QrScanCopy } from "../../shared/QrScanControl";
import { DeviceDescriptorFields } from "../device-descriptor/DeviceDescriptorFields";
import {
  type DeviceDescriptorDraft,
  descriptorFromDraft,
  draftFromDescriptor,
} from "../device-descriptor/deviceDescriptorText";
import {
  type ApproveDevicePairingEvent,
  INITIAL_APPROVE_DEVICE_PAIRING_STATE,
  transitionApproveDevicePairing,
} from "./approveDevicePairingState";
import "./DevicePairing.css";

const DEVICE_PAIRING_QR_COPY: QrScanCopy = {
  cameraAriaLabel: "Device pairing QR code camera",
  fallbackAction: "paste the pairing code",
  pointHint: "Point your camera at the pairing QR code on your new device.",
  rejectedMessage:
    "This QR code is not a Tearleads device pairing code. Scan the QR code shown on the new device.",
};

interface ApproveDevicePairingDialogProps {
  readonly isOpen: boolean;
  readonly layer?: MiniAppModalLayer | undefined;
  readonly onApproved?: ((deviceId: string) => void) | undefined;
  readonly onClose: () => void;
}

function parsePairingQrString(raw: string): string | null {
  return parseDevicePairingToken(raw) ? raw.trim() : null;
}

function formatShortDeviceId(deviceId: string): string {
  return deviceId.slice(0, 8);
}

function inspectOutcomeError(
  outcome: Exclude<InspectDevicePairingOutcome, { readonly status: "ready" }>,
): string {
  if (outcome.status === "invalid_token") {
    return "That pairing code is invalid. Scan the QR code or copy the full code from the new device.";
  }
  if (outcome.status === "not_found") {
    return "This pairing code was not found or has expired. Generate a new code on the other device.";
  }
  return `Could not verify pairing code: ${outcome.reason}`;
}

function approveOutcomeError(
  outcome: Exclude<
    ApproveDevicePairingOutcome,
    { readonly status: "approved" }
  >,
): string {
  if (outcome.status === "committed_not_delivered") {
    return `Device ${formatShortDeviceId(outcome.deviceId)} was added to your account, but the pairing code expired before confirmation reached it. Remove that device in Devices and start again.`;
  }
  if (outcome.status === "not_found") {
    return "The pairing request expired before it could be approved. Start again on the new device.";
  }
  return `Could not approve device: ${outcome.reason}`;
}

/** The user's edits, or what the candidate reported until they make one. */
function effectiveDescriptorDraft(
  draft: DeviceDescriptorDraft | null,
  candidate: DevicePairingCandidate,
): DeviceDescriptorDraft {
  return draft ?? draftFromDescriptor(candidate.reportedDescriptor);
}

function useApproveDevicePairingActions(
  dispatch: Dispatch<ApproveDevicePairingEvent>,
  label: string,
  descriptorDraft: DeviceDescriptorDraft | null,
  onApproved: ((deviceId: string) => void) | undefined,
) {
  const tearleads = useTearleads();

  const runInspect = useCallback(
    async (token: string) => {
      const request = Symbol("inspect-pairing");
      dispatch({ request, type: "inspect" });
      try {
        const outcome = await tearleads.devices.inspectPairing(token);
        if (outcome.status === "ready") {
          dispatch({
            candidate: outcome.candidate,
            request,
            type: "inspected",
          });
          return;
        }
        dispatch({
          message: inspectOutcomeError(outcome),
          request,
          type: "inspect-failed",
        });
      } catch (error: unknown) {
        dispatch({
          message:
            error instanceof Error
              ? error.message
              : "Could not verify the pairing code.",
          request,
          type: "inspect-failed",
        });
      }
    },
    [dispatch, tearleads],
  );

  const runApprove = useCallback(
    async (candidate: DevicePairingCandidate) => {
      const request = Symbol("approve-pairing");
      dispatch({ request, type: "approve" });
      try {
        const outcome = await tearleads.devices.approvePairing(candidate, {
          descriptor: descriptorFromDraft(
            effectiveDescriptorDraft(descriptorDraft, candidate),
          ),
          label: label.trim() || null,
        });
        if (outcome.status === "approved") {
          dispatch({ deviceId: outcome.deviceId, request, type: "approved" });
          onApproved?.(outcome.deviceId);
          return;
        }
        if (outcome.status === "committed_not_delivered") {
          onApproved?.(outcome.deviceId);
        }
        dispatch({
          message: approveOutcomeError(outcome),
          request,
          type: "approve-failed",
        });
      } catch (error: unknown) {
        dispatch({
          message:
            error instanceof Error
              ? error.message
              : "Could not approve device.",
          request,
          type: "approve-failed",
        });
      }
    },
    [descriptorDraft, dispatch, label, onApproved, tearleads],
  );

  return { runApprove, runInspect };
}

function EnterPairingCodeForm({
  cancelRef,
  error,
  fetching,
  onClose,
  onRawCodeChange,
  onSubmitToken,
  rawCode,
  titleId,
}: {
  readonly cancelRef: RefObject<HTMLButtonElement | null>;
  readonly error: string | null;
  readonly fetching: boolean;
  readonly onClose: () => void;
  readonly onRawCodeChange: (value: string) => void;
  readonly onSubmitToken: (token: string) => void;
  readonly rawCode: string;
  readonly titleId: string;
}) {
  const codeInputId = useId();
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!fetching) onSubmitToken(rawCode);
  };
  return (
    <MiniAppModalForm onSubmit={handleSubmit}>
      <h2 id={titleId}>Pair a new device</h2>
      <p>
        Scan the pairing QR code shown on your new device, or paste its pairing
        code below. No recovery phrase leaves this device.
      </p>
      <QrScanControl
        copy={DEVICE_PAIRING_QR_COPY}
        disabled={fetching}
        label="Scan Pairing QR Code"
        onScan={(token) => {
          onRawCodeChange(token);
          onSubmitToken(token);
        }}
        parse={parsePairingQrString}
      />
      <MiniAppField htmlFor={codeInputId}>
        <span>Pairing code</span>
        <MiniAppInput
          autoComplete="off"
          disabled={fetching}
          id={codeInputId}
          onChange={(event) => onRawCodeChange(event.target.value)}
          placeholder="tearleads-pair:v1:..."
          value={rawCode}
        />
      </MiniAppField>
      {error && (
        <MiniAppStatus role="alert" tone="error">
          {error}
        </MiniAppStatus>
      )}
      <MiniAppActions>
        <MiniAppButton
          disabled={fetching}
          onClick={onClose}
          ref={cancelRef}
          type="button"
        >
          Cancel
        </MiniAppButton>
        <MiniAppButton
          disabled={fetching || rawCode.trim().length === 0}
          loading={fetching}
          type="submit"
        >
          {fetching ? "Verifying..." : "Continue"}
        </MiniAppButton>
      </MiniAppActions>
    </MiniAppModalForm>
  );
}

function ConfirmDeviceForm({
  approving,
  cancelRef,
  candidate,
  descriptorDraft,
  error,
  label,
  onApprove,
  onBack,
  onDescriptorChange,
  onLabelChange,
  titleId,
}: {
  readonly approving: boolean;
  readonly cancelRef: RefObject<HTMLButtonElement | null>;
  readonly candidate: DevicePairingCandidate;
  readonly descriptorDraft: DeviceDescriptorDraft;
  readonly error: string | null;
  readonly label: string;
  readonly onApprove: () => void;
  readonly onBack: () => void;
  readonly onDescriptorChange: (draft: DeviceDescriptorDraft) => void;
  readonly onLabelChange: (value: string) => void;
  readonly titleId: string;
}) {
  const labelInputId = useId();
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!approving) onApprove();
  };
  return (
    <MiniAppModalForm onSubmit={handleSubmit}>
      <h2 id={titleId}>Confirm new device</h2>
      <p>
        Check that this verification code matches the code shown on your new
        device before approving:
      </p>
      <MiniAppModalHighlight>
        <div className="device-pairing-sas">{candidate.sasCode}</div>
      </MiniAppModalHighlight>
      <MiniAppStatus>
        Device ID: {formatShortDeviceId(candidate.deviceId)}
      </MiniAppStatus>
      <MiniAppField htmlFor={labelInputId}>
        <span>Device name (optional)</span>
        <MiniAppInput
          disabled={approving}
          id={labelInputId}
          maxLength={128}
          onChange={(event) => onLabelChange(event.target.value)}
          placeholder="e.g. Work Laptop or iPhone"
          value={label}
        />
      </MiniAppField>
      <DeviceDescriptorFields
        disabled={approving}
        draft={descriptorDraft}
        onChange={onDescriptorChange}
        reported={candidate.reportedDescriptor !== null}
      />
      {error && (
        <MiniAppStatus role="alert" tone="error">
          {error}
        </MiniAppStatus>
      )}
      <MiniAppActions>
        <MiniAppButton
          disabled={approving}
          onClick={onBack}
          ref={cancelRef}
          type="button"
        >
          Back
        </MiniAppButton>
        <MiniAppButton loading={approving} type="submit">
          {approving ? "Approving..." : "Approve Device"}
        </MiniAppButton>
      </MiniAppActions>
    </MiniAppModalForm>
  );
}

function ApproveDevicePairingDialogContent({
  layer = "raised",
  onApproved,
  onClose,
}: Omit<ApproveDevicePairingDialogProps, "isOpen">) {
  const [state, dispatch] = useReducer(
    transitionApproveDevicePairing,
    INITIAL_APPROVE_DEVICE_PAIRING_STATE,
  );
  const [rawCode, setRawCode] = useState("");
  const [label, setLabel] = useState("");
  const [descriptorDraft, setDescriptorDraft] =
    useState<DeviceDescriptorDraft | null>(null);
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);

  const busy = state.status === "fetching" || state.status === "approving";
  const handleEscape = useCallback(() => {
    if (!busy) onClose();
  }, [busy, onClose]);
  useModalEscapeAndFocusRestore(handleEscape, cancelRef);

  const { runApprove, runInspect } = useApproveDevicePairingActions(
    dispatch,
    label,
    descriptorDraft,
    onApproved,
  );

  return (
    <MiniAppModalBackdrop
      layer={layer}
      onContextMenu={(event) => event.stopPropagation()}
      role="presentation"
    >
      <MiniAppModalPanel
        aria-labelledby={titleId}
        aria-modal="true"
        role="dialog"
      >
        {state.status === "entering" || state.status === "fetching" ? (
          <EnterPairingCodeForm
            cancelRef={cancelRef}
            error={state.status === "entering" ? state.error : null}
            fetching={state.status === "fetching"}
            onClose={onClose}
            onRawCodeChange={setRawCode}
            onSubmitToken={(token) => void runInspect(token)}
            rawCode={rawCode}
            titleId={titleId}
          />
        ) : state.status === "confirming" || state.status === "approving" ? (
          <ConfirmDeviceForm
            approving={state.status === "approving"}
            cancelRef={cancelRef}
            candidate={state.candidate}
            descriptorDraft={effectiveDescriptorDraft(
              descriptorDraft,
              state.candidate,
            )}
            error={state.status === "confirming" ? state.error : null}
            label={label}
            onApprove={() => void runApprove(state.candidate)}
            onBack={() => {
              dispatch({ type: "reset" });
              setLabel("");
              setDescriptorDraft(null);
            }}
            onDescriptorChange={setDescriptorDraft}
            onLabelChange={setLabel}
            titleId={titleId}
          />
        ) : (
          <div className="mini-app-modal-form">
            <h2 id={titleId}>Device paired</h2>
            <MiniAppStatus>
              Device {formatShortDeviceId(state.deviceId)} has been added to
              your account and can now sign in.
            </MiniAppStatus>
            <MiniAppActions>
              <MiniAppButton onClick={onClose} ref={cancelRef} type="button">
                Done
              </MiniAppButton>
            </MiniAppActions>
          </div>
        )}
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

export function ApproveDevicePairingDialog({
  isOpen,
  layer,
  onApproved,
  onClose,
}: ApproveDevicePairingDialogProps) {
  if (!isOpen) return null;
  return (
    <ApproveDevicePairingDialogContent
      layer={layer}
      onApproved={onApproved}
      onClose={onClose}
    />
  );
}
