import type {
  SessionTwoFactorCode,
  StartedDevicePairing,
} from "@tearleads/client-sdk";
import encodeQR from "qr";
import { useMemo } from "react";
import {
  MiniAppButton,
  MiniAppModalHighlight,
  MiniAppStatePanel,
  MiniAppStatus,
  MiniAppToolbar,
} from "../../mini-app/MiniAppLayout";
import { TwoFactorSignInForm } from "../TwoFactorSignInForm";
import type { PairThisDeviceState } from "./pairThisDeviceState";

function AwaitingApprovalBody({
  copied,
  onBack,
  onCopy,
  onRetry,
  pairing,
}: {
  readonly copied: boolean;
  readonly onBack: () => void;
  readonly onCopy: () => void;
  readonly onRetry: () => void;
  readonly pairing: StartedDevicePairing;
}) {
  const qrDataUrl = useMemo(() => {
    const svg = encodeQR(pairing.token, "svg", { border: 4, ecc: "medium" });
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }, [pairing.token]);

  return (
    <div className="device-pairing-initiator">
      <img
        alt="Device pairing QR code"
        className="device-pairing-qr"
        src={qrDataUrl}
      />
      <MiniAppStatus>
        Verify this security code matches on your other device:
      </MiniAppStatus>
      <MiniAppModalHighlight className="device-pairing-sas">
        {pairing.sasCode}
      </MiniAppModalHighlight>
      <MiniAppToolbar wrap>
        <MiniAppButton onClick={onBack} type="button" variant="ghost">
          Back
        </MiniAppButton>
        <MiniAppButton onClick={onCopy} type="button">
          {copied ? "Copied!" : "Copy pairing code"}
        </MiniAppButton>
        <MiniAppButton onClick={onRetry} type="button" variant="ghost">
          New code
        </MiniAppButton>
      </MiniAppToolbar>
    </div>
  );
}

function ConfirmingApprovalView({
  onBack,
  onConfirmApproval,
  signingFingerprint,
  userId,
}: {
  readonly onBack: () => void;
  readonly onConfirmApproval: () => void;
  readonly signingFingerprint: string;
  readonly userId: string;
}) {
  const shortFingerprint = `${signingFingerprint.slice(0, 16)}…${signingFingerprint.slice(-8)}`;
  return (
    <MiniAppStatePanel
      description="Confirm that this pairing request was approved by your own Tearleads account before signing this device in."
      title="Confirm account to join"
    >
      <MiniAppModalHighlight className="device-pairing-sas">
        {shortFingerprint}
      </MiniAppModalHighlight>
      <MiniAppStatus>Account ID: {userId}</MiniAppStatus>
      <MiniAppToolbar wrap>
        <MiniAppButton onClick={onBack} type="button" variant="ghost">
          Cancel
        </MiniAppButton>
        <MiniAppButton onClick={onConfirmApproval} type="button">
          Pair with this account
        </MiniAppButton>
      </MiniAppToolbar>
    </MiniAppStatePanel>
  );
}

export function PairThisDeviceView({
  onBack,
  onConfirmApproval,
  onCopy,
  onRetry,
  onSubmitTwoFactor,
  state,
}: {
  readonly onBack: () => void;
  readonly onConfirmApproval: () => void;
  readonly onCopy: () => void;
  readonly onRetry: () => void;
  readonly onSubmitTwoFactor: (
    twoFactor: SessionTwoFactorCode,
  ) => Promise<boolean>;
  readonly state: PairThisDeviceState;
}) {
  switch (state.status) {
    case "starting":
      return (
        <MiniAppStatePanel
          busy
          description="Generating fresh device keys and a one-time pairing code."
          title="Preparing device pairing"
        >
          <MiniAppToolbar wrap>
            <MiniAppButton onClick={onBack} type="button" variant="ghost">
              Back
            </MiniAppButton>
          </MiniAppToolbar>
        </MiniAppStatePanel>
      );
    case "completing":
      return (
        <MiniAppStatePanel
          busy
          description="Verifying your account's device chain and signing this device in."
          title="Completing pairing"
        />
      );
    case "confirming-approval":
      return (
        <ConfirmingApprovalView
          onBack={onBack}
          onConfirmApproval={onConfirmApproval}
          signingFingerprint={state.signingFingerprint}
          userId={state.userId}
        />
      );
    case "awaiting-two-factor":
      return (
        <MiniAppStatePanel
          description="Two-factor authentication is required to finish signing this device in."
          title="Verify two-factor code"
        >
          <MiniAppStatus role="alert" tone="error">
            {state.message}
          </MiniAppStatus>
          <TwoFactorSignInForm
            authenticate={onSubmitTwoFactor}
            authenticating={false}
          />
          <MiniAppToolbar wrap>
            <MiniAppButton onClick={onBack} type="button" variant="ghost">
              Back
            </MiniAppButton>
          </MiniAppToolbar>
        </MiniAppStatePanel>
      );
    case "expired":
    case "error":
      return (
        <MiniAppStatePanel
          description={state.message}
          title={
            state.status === "expired"
              ? "Pairing code expired"
              : "Could not pair this device"
          }
        >
          <MiniAppToolbar wrap>
            <MiniAppButton onClick={onBack} type="button" variant="ghost">
              Back
            </MiniAppButton>
            <MiniAppButton onClick={onRetry} type="button">
              Generate new code
            </MiniAppButton>
          </MiniAppToolbar>
        </MiniAppStatePanel>
      );
    case "awaiting-approval":
      return (
        <MiniAppStatePanel
          description="Scan this QR code from a signed-in Tearleads device, or paste the pairing code there."
          title="Pair this device"
        >
          <AwaitingApprovalBody
            copied={state.copied}
            onBack={onBack}
            onCopy={onCopy}
            onRetry={onRetry}
            pairing={state.pairing}
          />
        </MiniAppStatePanel>
      );
  }
}
