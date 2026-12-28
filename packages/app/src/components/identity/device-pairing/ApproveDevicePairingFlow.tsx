import type { DevicePairingCandidate } from "@tearleads/client-sdk";
import {
  type FormEvent,
  type RefObject,
  useEffect,
  useId,
  useReducer,
  useState,
} from "react";
import { CheckCircleIcon, ClipboardTextIcon } from "../../icons/themedIcons";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppField,
  MiniAppFieldGroup,
  MiniAppInput,
  MiniAppModalForm,
  MiniAppStatus,
} from "../../mini-app/MiniAppLayout";
import { QrScanControl, type QrScanCopy } from "../../shared/QrScanControl";
import { DeviceDescriptorFields } from "../device-descriptor/DeviceDescriptorFields";
import {
  type DeviceDescriptorDraft,
  deviceDescriptorDraftProblem,
} from "../device-descriptor/deviceDescriptorText";
import {
  INITIAL_APPROVE_DEVICE_PAIRING_STATE,
  transitionApproveDevicePairing,
} from "./approveDevicePairingState";
import { usePairingCountdown } from "./pairingCountdown";
import {
  formatShortDeviceId,
  parsePairingQrString,
  useApproveDevicePairingActions,
} from "./useApproveDevicePairingActions";
import "./DevicePairing.css";

const DEVICE_PAIRING_QR_COPY: QrScanCopy = {
  cameraAriaLabel: "Device pairing QR code camera",
  fallbackAction: "paste the pairing code",
  pointHint: "Point your camera at the pairing QR code on your new device.",
  rejectedMessage:
    "This QR code is not a Tearleads device pairing code. Scan the QR code shown on the new device.",
};

export interface ApproveDevicePairingFlowProps {
  readonly cancelRef?: RefObject<HTMLButtonElement | null> | undefined;
  readonly defaultScanning?: boolean | undefined;
  readonly embedded?: boolean | undefined;
  readonly onApproved?: ((deviceId: string) => void) | undefined;
  readonly onBusyChange?: ((busy: boolean) => void) | undefined;
  readonly onClose: () => void;
  readonly titleId?: string | undefined;
}

function canReadClipboard(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.readText === "function"
  );
}

function EnterPairingCodeForm({
  cancelRef,
  defaultScanning,
  embedded,
  error,
  fetching,
  onClose,
  onRawCodeChange,
  onSubmitToken,
  rawCode,
  titleId,
}: {
  readonly cancelRef?: RefObject<HTMLButtonElement | null> | undefined;
  readonly defaultScanning: boolean;
  readonly embedded: boolean;
  readonly error: string | null;
  readonly fetching: boolean;
  readonly onClose: () => void;
  readonly onRawCodeChange: (value: string) => void;
  readonly onSubmitToken: (token: string) => void;
  readonly rawCode: string;
  readonly titleId?: string | undefined;
}) {
  const codeInputId = useId();
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const showPaste = canReadClipboard();

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!fetching) onSubmitToken(rawCode);
  };

  const handlePasteFromClipboard = () => {
    const readText = navigator.clipboard?.readText;
    if (!readText) return;
    setPasteNotice(null);
    void readText
      .call(navigator.clipboard)
      .then((text) => {
        const trimmed = text.trim();
        if (!trimmed) {
          setPasteNotice("Clipboard is empty.");
          return;
        }
        onRawCodeChange(trimmed);
      })
      .catch(() => {
        setPasteNotice(
          "Could not read clipboard. Paste the code directly into the field.",
        );
      });
  };

  return (
    <MiniAppModalForm onSubmit={handleSubmit}>
      {!embedded && <h2 id={titleId}>Pair a new device</h2>}
      <p className="device-pairing-description">
        Scan the pairing QR code shown on your new device, or paste its pairing
        code below. No recovery phrase leaves this device.
      </p>
      <QrScanControl
        copy={DEVICE_PAIRING_QR_COPY}
        defaultScanning={defaultScanning}
        disabled={fetching}
        label="Scan Pairing QR Code"
        onScan={(token) => {
          setPasteNotice(null);
          onRawCodeChange(token);
          onSubmitToken(token);
        }}
        parse={parsePairingQrString}
      />
      <MiniAppFieldGroup>
        <label htmlFor={codeInputId}>Pairing code</label>
        <div className="mini-app-field-control">
          <MiniAppInput
            autoComplete="off"
            className="device-pairing-code-input"
            disabled={fetching}
            id={codeInputId}
            onChange={(event) => {
              setPasteNotice(null);
              onRawCodeChange(event.target.value);
            }}
            placeholder="tearleads-pair:v1:..."
            value={rawCode}
          />
          {showPaste && (
            <MiniAppButton
              disabled={fetching}
              onClick={handlePasteFromClipboard}
              type="button"
              variant="ghost"
              withIcon
            >
              <ClipboardTextIcon aria-hidden="true" size={16} />
              Paste
            </MiniAppButton>
          )}
        </div>
      </MiniAppFieldGroup>
      {pasteNotice && <MiniAppStatus>{pasteNotice}</MiniAppStatus>}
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
  embedded,
  error,
  label,
  onApprove,
  onBack,
  onDescriptorChange,
  onLabelChange,
  titleId,
}: {
  readonly approving: boolean;
  readonly cancelRef?: RefObject<HTMLButtonElement | null> | undefined;
  readonly candidate: DevicePairingCandidate;
  readonly descriptorDraft: DeviceDescriptorDraft;
  readonly embedded: boolean;
  readonly error: string | null;
  readonly label: string;
  readonly onApprove: () => void;
  readonly onBack: () => void;
  readonly onDescriptorChange: (draft: DeviceDescriptorDraft) => void;
  readonly onLabelChange: (value: string) => void;
  readonly titleId?: string | undefined;
}) {
  const labelInputId = useId();
  const { countdownExpired, remainingLabel } = usePairingCountdown(
    candidate.expiresAt,
  );
  const descriptorProblem = deviceDescriptorDraftProblem(descriptorDraft);
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!approving && descriptorProblem === null) onApprove();
  };
  return (
    <MiniAppModalForm onSubmit={handleSubmit}>
      {embedded ? (
        <h3 className="device-pairing-step-heading">Confirm new device</h3>
      ) : (
        <h2 id={titleId}>Confirm new device</h2>
      )}
      <p className="device-pairing-description">
        Check that this verification code matches the code shown on your new
        device before approving:
      </p>
      <div className="device-pairing-sas-card">
        <span className="device-pairing-sas-label">Verification code</span>
        <div className="device-pairing-sas">{candidate.sasCode}</div>
      </div>
      <div className="device-pairing-meta">
        <MiniAppStatus>
          Device ID: {formatShortDeviceId(candidate.deviceId)}
        </MiniAppStatus>
        {countdownExpired ? (
          <MiniAppStatus tone="error">Code may have expired</MiniAppStatus>
        ) : remainingLabel ? (
          <MiniAppStatus>Expires in {remainingLabel}</MiniAppStatus>
        ) : null}
      </div>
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
        note={
          candidate.reportedDescriptor === null
            ? "The new device did not report its platform."
            : "The new device reported this. Correct it if it is wrong."
        }
        onChange={onDescriptorChange}
        problem={descriptorProblem}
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
        <MiniAppButton
          disabled={descriptorProblem !== null}
          loading={approving}
          type="submit"
        >
          {approving ? "Approving..." : "Approve Device"}
        </MiniAppButton>
      </MiniAppActions>
    </MiniAppModalForm>
  );
}

export function ApproveDevicePairingFlow({
  cancelRef,
  defaultScanning = false,
  embedded = false,
  onApproved,
  onBusyChange,
  onClose,
  titleId,
}: ApproveDevicePairingFlowProps) {
  const [state, dispatch] = useReducer(
    transitionApproveDevicePairing,
    INITIAL_APPROVE_DEVICE_PAIRING_STATE,
  );
  const [rawCode, setRawCode] = useState("");

  const busy = state.status === "fetching" || state.status === "approving";
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);
  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);

  const { runApprove, runInspect } = useApproveDevicePairingActions(
    dispatch,
    onApproved,
  );

  const resetToEnter = () => {
    dispatch({ type: "reset" });
    setRawCode("");
  };

  if (state.status === "entering" || state.status === "fetching") {
    return (
      <EnterPairingCodeForm
        cancelRef={cancelRef}
        defaultScanning={
          defaultScanning && state.status === "entering" && state.autoScan
        }
        embedded={embedded}
        error={state.status === "entering" ? state.error : null}
        fetching={state.status === "fetching"}
        onClose={onClose}
        onRawCodeChange={setRawCode}
        onSubmitToken={(token) => void runInspect(token)}
        rawCode={rawCode}
        titleId={titleId}
      />
    );
  }

  if (state.status === "confirming" || state.status === "approving") {
    return (
      <ConfirmDeviceForm
        approving={state.status === "approving"}
        cancelRef={cancelRef}
        candidate={state.candidate}
        descriptorDraft={state.descriptor}
        embedded={embedded}
        error={state.status === "confirming" ? state.error : null}
        label={state.label}
        onApprove={() =>
          void runApprove(state.candidate, state.descriptor, state.label)
        }
        onBack={() => dispatch({ type: "back" })}
        onDescriptorChange={(descriptor) =>
          dispatch({ descriptor, type: "edit-descriptor" })
        }
        onLabelChange={(label) => dispatch({ label, type: "edit-label" })}
        titleId={titleId}
      />
    );
  }

  return (
    <div className="device-pairing-success">
      <span className="device-pairing-success-icon" aria-hidden="true">
        <CheckCircleIcon size={36} weight="light" />
      </span>
      {embedded ? <h3>Device paired</h3> : <h2 id={titleId}>Device paired</h2>}
      <MiniAppStatus>
        Device {formatShortDeviceId(state.deviceId)} has been added to your
        account and can now sign in.
      </MiniAppStatus>
      {state.descriptorError && (
        <MiniAppStatus role="alert" tone="error">
          Check its platform in Devices. Your change to it may not have been
          saved: {state.descriptorError}
        </MiniAppStatus>
      )}
      <MiniAppActions>
        <MiniAppButton onClick={resetToEnter} type="button" variant="ghost">
          Pair another device
        </MiniAppButton>
        <MiniAppButton onClick={onClose} ref={cancelRef} type="button">
          Done
        </MiniAppButton>
      </MiniAppActions>
    </div>
  );
}
