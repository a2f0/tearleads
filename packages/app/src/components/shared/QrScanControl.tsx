import { useEffect, useEffectEvent, useReducer, useRef, useState } from "react";
import { RecoveryKeyScanOverlay } from "../identity/recovery-key/RecoveryKeyScanOverlay";
import { startRecoveryKeyCamera } from "../identity/recovery-key/recoveryKeyCamera";
import {
  INITIAL_RECOVERY_KEY_SCAN_STATE,
  type RecoveryKeyScanState,
  transitionRecoveryKeyScan,
} from "../identity/recovery-key/recoveryKeyScanState";
import { MiniAppButton, MiniAppStatus } from "../mini-app/MiniAppLayout";
import "../identity/recovery-key/RecoveryKeyScan.css";

export interface QrScanCopy {
  readonly cameraAriaLabel: string;
  readonly fallbackAction: string;
  readonly pointHint: string;
  readonly rejectedMessage: string;
}

function scanAlert(
  state: RecoveryKeyScanState,
  rejectedMessage: string,
): string | null {
  if (state.status === "failed") return state.message;
  return state.status === "rejected" ? rejectedMessage : null;
}

function scanHint(
  state: RecoveryKeyScanState,
  pointHint: string,
): string | null {
  switch (state.status) {
    case "starting":
      return "Starting the camera...";
    case "searching":
    case "rejected":
      return pointHint;
    case "located":
      return "QR code found. Hold steady while it is read.";
    case "failed":
      return null;
  }
}

function QrScanCamera<T>({
  copy,
  onCancel,
  onScan,
  parse,
}: {
  readonly copy: QrScanCopy;
  readonly onCancel: () => void;
  readonly onScan: (parsed: T) => void;
  readonly parse: (raw: string) => T | null;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [state, dispatch] = useReducer(
    transitionRecoveryKeyScan,
    INITIAL_RECOVERY_KEY_SCAN_STATE,
  );
  const cancel = useEffectEvent(onCancel);
  const accept = useEffectEvent((value: string) => {
    const parsed = parse(value);
    if (parsed === null) return false;
    onScan(parsed);
    return true;
  });

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const stop = startRecoveryKeyCamera(video, {
      fallbackAction: copy.fallbackAction,
      onDecode: (value) => accept(value),
      onError: (message) => dispatch({ type: "fail", message }),
      onFrame: (frame) => dispatch({ type: "frame", frame }),
    });
    const close = () => {
      stop();
      cancel();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") close();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", close);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", close);
    };
  }, [copy.fallbackAction]);

  const hint = scanHint(state, copy.pointHint);
  const alert = scanAlert(state, copy.rejectedMessage);
  const frame = "frame" in state ? state.frame : undefined;
  return (
    <div className="recovery-key-scan">
      <div
        className="recovery-key-scan-viewport"
        style={
          frame
            ? { aspectRatio: `${frame.width} / ${frame.height}` }
            : undefined
        }
      >
        <video
          aria-label={copy.cameraAriaLabel}
          className="recovery-key-scan-camera"
          muted
          playsInline
          ref={videoRef}
        />
        <RecoveryKeyScanOverlay state={state} />
      </div>
      {hint && <MiniAppStatus>{hint}</MiniAppStatus>}
      {alert && (
        <MiniAppStatus role="alert" tone="error">
          {alert}
        </MiniAppStatus>
      )}
      <MiniAppButton onClick={onCancel} type="button">
        Cancel Scan
      </MiniAppButton>
    </div>
  );
}

/** Payload-agnostic QR camera scanner control reusable across pairing and recovery. */
export function QrScanControl<T>({
  copy,
  defaultScanning = false,
  disabled,
  label,
  onScan,
  parse,
}: {
  readonly copy: QrScanCopy;
  readonly defaultScanning?: boolean | undefined;
  readonly disabled: boolean;
  readonly label: string;
  readonly onScan: (parsed: T) => void;
  readonly parse: (raw: string) => T | null;
}) {
  const [scanning, setScanning] = useState(defaultScanning && !disabled);
  if (disabled && scanning) setScanning(false);

  if (scanning && !disabled) {
    return (
      <QrScanCamera
        copy={copy}
        onCancel={() => setScanning(false)}
        onScan={(parsed) => {
          setScanning(false);
          onScan(parsed);
        }}
        parse={parse}
      />
    );
  }
  return (
    <MiniAppButton
      disabled={disabled}
      onClick={() => setScanning(true)}
      type="button"
    >
      {label}
    </MiniAppButton>
  );
}
