import { recoveryKeyScanPhrase } from "../../../identity/recovery/recoveryKeyScanPhrase";
import { QrScanControl, type QrScanCopy } from "../../shared/QrScanControl";

const RECOVERY_KEY_QR_COPY: QrScanCopy = {
  cameraAriaLabel: "Recovery QR code camera",
  fallbackAction: "enter your passphrase",
  pointHint: "Point your camera at your recovery QR code.",
  rejectedMessage:
    "This QR code does not contain a valid recovery key. Scan the recovery QR code from Identity Manager or your printed recovery key.",
};

export function RecoveryKeyScanControl({
  disabled,
  label,
  onScan,
}: {
  disabled: boolean;
  label: string;
  onScan: (phrase: string) => void;
}) {
  return (
    <QrScanControl
      copy={RECOVERY_KEY_QR_COPY}
      disabled={disabled}
      label={label}
      onScan={onScan}
      parse={recoveryKeyScanPhrase}
    />
  );
}
