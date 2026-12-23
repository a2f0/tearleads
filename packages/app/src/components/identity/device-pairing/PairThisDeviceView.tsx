import type {
  SessionTwoFactorCode,
  StartedDevicePairing,
} from "@tearleads/client-sdk";
import encodeQR from "qr";
import { useId, useMemo } from "react";
import {
  ArrowsClockwiseIcon,
  CheckIcon,
  ClipboardIcon,
} from "../../icons/themedIcons";
import {
  MiniAppButton,
  MiniAppInput,
  MiniAppModalHighlight,
  MiniAppStatePanel,
  MiniAppStatus,
  MiniAppToolbar,
} from "../../mini-app/MiniAppLayout";
import { IdentityLinkSignIn } from "../IdentityLinkSignIn";
import { TwoFactorSignInForm } from "../TwoFactorSignInForm";
import { usePairingCountdown } from "./pairingCountdown";
import type {
  PairThisDeviceCopyStatus,
  PairThisDeviceState,
} from "./pairThisDeviceState";

function AwaitingApprovalBody({
  accountSwitchNotice,
  cancelLabel,
  copyStatus,
  onBack,
  onCopy,
  onRetry,
  pairing,
}: {
  readonly accountSwitchNotice?: string | null | undefined;
  readonly cancelLabel: string;
  readonly copyStatus: PairThisDeviceCopyStatus;
  readonly onBack: () => void;
  readonly onCopy: () => void;
  readonly onRetry: () => void;
  readonly pairing: StartedDevicePairing;
}) {
  const codeFieldId = useId();
  const copied = copyStatus.status === "copied";
  const copyError = copyStatus.status === "failed" ? copyStatus.message : null;
  const { countdownExpired, remainingLabel } = usePairingCountdown(
    pairing.expiresAt,
  );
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
      <div className="device-pairing-sas-card">
        <span className="device-pairing-sas-label">Verification code</span>
        <div className="device-pairing-sas">{pairing.sasCode}</div>
      </div>
      <MiniAppStatus>
        Verify this security code matches on your other device.
      </MiniAppStatus>
      <div className="device-pairing-live-status" aria-live="polite">
        {!countdownExpired && (
          <span className="device-pairing-live-spinner" aria-hidden="true" />
        )}
        <span>
          {countdownExpired
            ? "Pairing code expired — generate a new code."
            : remainingLabel
              ? `Waiting for approval · Expires in ${remainingLabel}`
              : "Waiting for approval…"}
        </span>
      </div>
      <div className="device-pairing-code-row">
        <MiniAppInput
          aria-label="This device's pairing code"
          className="device-pairing-code-input"
          id={codeFieldId}
          onFocus={(event) => event.currentTarget.select()}
          readOnly
          value={pairing.token}
        />
        <MiniAppButton onClick={onCopy} type="button" withIcon>
          {copied ? (
            <CheckIcon aria-hidden="true" size={16} />
          ) : (
            <ClipboardIcon aria-hidden="true" size={16} />
          )}
          {copied ? "Copied!" : "Copy pairing code"}
        </MiniAppButton>
      </div>
      {copyError && <MiniAppStatus role="alert">{copyError}</MiniAppStatus>}
      {accountSwitchNotice && (
        <MiniAppStatus>{accountSwitchNotice}</MiniAppStatus>
      )}
      <MiniAppToolbar wrap>
        <MiniAppButton onClick={onBack} type="button" variant="ghost">
          {cancelLabel}
        </MiniAppButton>
        <MiniAppButton onClick={onRetry} type="button" variant="ghost" withIcon>
          <ArrowsClockwiseIcon aria-hidden="true" size={16} />
          New code
        </MiniAppButton>
      </MiniAppToolbar>
    </div>
  );
}

function ConfirmingApprovalView({
  alreadySignedInSameAccount,
  cancelLabel,
  onBack,
  onConfirmApproval,
  sasCode,
  signingFingerprint,
  switchNotice,
  userId,
}: {
  readonly alreadySignedInSameAccount: boolean;
  readonly cancelLabel: string;
  readonly onBack: () => void;
  readonly onConfirmApproval: () => void;
  readonly sasCode: string;
  readonly signingFingerprint: string;
  readonly switchNotice?: string | null | undefined;
  readonly userId: string;
}) {
  const shortFingerprint = `${signingFingerprint.slice(0, 16)}…${signingFingerprint.slice(-8)}`;
  return (
    <MiniAppStatePanel
      description="Confirm that this pairing request was approved by your own Tearleads account before signing this device in."
      title="Confirm account to join"
    >
      <MiniAppModalHighlight className="device-pairing-fingerprint">
        {shortFingerprint}
      </MiniAppModalHighlight>
      <MiniAppStatus>Account ID: {userId}</MiniAppStatus>
      <MiniAppStatus>Verification code: {sasCode}</MiniAppStatus>
      {alreadySignedInSameAccount && (
        <MiniAppStatus role="alert" tone="error">
          This device is already signed into this account.
        </MiniAppStatus>
      )}
      {switchNotice && <MiniAppStatus>{switchNotice}</MiniAppStatus>}
      <MiniAppToolbar wrap>
        <MiniAppButton onClick={onBack} type="button" variant="ghost">
          {cancelLabel === "Back" ? "Cancel" : cancelLabel}
        </MiniAppButton>
        <MiniAppButton
          disabled={alreadySignedInSameAccount}
          onClick={onConfirmApproval}
          type="button"
        >
          Pair with this account
        </MiniAppButton>
      </MiniAppToolbar>
    </MiniAppStatePanel>
  );
}

function AwaitingApprovalSection({
  accountSwitchNotice,
  cancelLabel,
  copyStatus,
  embedded,
  onBack,
  onCopy,
  onRetry,
  pairing,
}: {
  readonly accountSwitchNotice?: string | null | undefined;
  readonly cancelLabel: string;
  readonly copyStatus: PairThisDeviceCopyStatus;
  readonly embedded: boolean;
  readonly onBack: () => void;
  readonly onCopy: () => void;
  readonly onRetry: () => void;
  readonly pairing: StartedDevicePairing;
}) {
  const body = (
    <AwaitingApprovalBody
      accountSwitchNotice={accountSwitchNotice}
      cancelLabel={cancelLabel}
      copyStatus={copyStatus}
      onBack={onBack}
      onCopy={onCopy}
      onRetry={onRetry}
      pairing={pairing}
    />
  );
  if (embedded) {
    return (
      <div className="device-pairing-initiator">
        <p className="device-pairing-description">
          Scan this QR code from a signed-in Tearleads device, or copy the
          pairing code into its Pair Device dialog.
        </p>
        {body}
      </div>
    );
  }
  return (
    <MiniAppStatePanel
      description="Scan this QR code from a signed-in Tearleads device, or paste the pairing code there."
      title="Pair this device"
    >
      {body}
    </MiniAppStatePanel>
  );
}

function StillRegisteredView({
  cancelLabel,
  onBack,
  onPairAnyAccount,
}: {
  readonly cancelLabel: string;
  readonly onBack: () => void;
  readonly onPairAnyAccount: () => void;
}) {
  return (
    <MiniAppStatePanel
      description="This device is still registered with its account, so it needs no pairing. Sign in instead."
      title="No pairing needed"
    >
      <MiniAppToolbar wrap>
        <IdentityLinkSignIn />
        <MiniAppButton onClick={onPairAnyAccount} type="button" variant="ghost">
          Pair with another account
        </MiniAppButton>
        <MiniAppButton onClick={onBack} type="button" variant="ghost">
          {cancelLabel}
        </MiniAppButton>
      </MiniAppToolbar>
    </MiniAppStatePanel>
  );
}

export function PairThisDeviceView({
  accountSwitchNotice,
  alreadySignedInSameAccount = false,
  cancelLabel = "Back",
  confirmSwitchNotice,
  embedded = false,
  onBack,
  onConfirmApproval,
  onCopy,
  onPairAnyAccount,
  onRetry,
  onSubmitTwoFactor,
  state,
}: {
  readonly accountSwitchNotice?: string | null | undefined;
  readonly alreadySignedInSameAccount?: boolean | undefined;
  readonly cancelLabel?: string | undefined;
  readonly confirmSwitchNotice?: string | null | undefined;
  readonly embedded?: boolean | undefined;
  readonly onBack: () => void;
  readonly onConfirmApproval: () => void;
  readonly onCopy: () => void;
  readonly onPairAnyAccount: () => void;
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
              {cancelLabel}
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
          alreadySignedInSameAccount={alreadySignedInSameAccount}
          cancelLabel={cancelLabel}
          onBack={onBack}
          onConfirmApproval={onConfirmApproval}
          sasCode={state.pairing.sasCode}
          signingFingerprint={state.signingFingerprint}
          switchNotice={confirmSwitchNotice}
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
              {cancelLabel}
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
              {cancelLabel}
            </MiniAppButton>
            <MiniAppButton onClick={onRetry} type="button">
              Generate new code
            </MiniAppButton>
          </MiniAppToolbar>
        </MiniAppStatePanel>
      );
    case "still-registered":
      return (
        <StillRegisteredView
          cancelLabel={cancelLabel}
          onBack={onBack}
          onPairAnyAccount={onPairAnyAccount}
        />
      );
    case "paired":
      return null;
    case "awaiting-approval":
      return (
        <AwaitingApprovalSection
          accountSwitchNotice={accountSwitchNotice}
          cancelLabel={cancelLabel}
          copyStatus={state.copyStatus}
          embedded={embedded}
          onBack={onBack}
          onCopy={onCopy}
          onRetry={onRetry}
          pairing={state.pairing}
        />
      );
  }
}
