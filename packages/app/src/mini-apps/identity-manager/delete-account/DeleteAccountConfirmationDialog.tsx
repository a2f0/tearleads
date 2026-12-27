import type { DeleteAccountInput } from "@tearleads/client-sdk/engine-workflows";
import { type FormEvent, useCallback, useId, useRef, useState } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppField,
  MiniAppInput,
  MiniAppModalBackdrop,
  MiniAppModalForm,
  MiniAppModalPanel,
  MiniAppStatus,
  useModalEscapeAndFocusRestore,
} from "../../../components/mini-app/MiniAppLayout";
import {
  isPhraseConfirmed,
  PhraseConfirmationField,
} from "../../../components/shared/PhraseConfirmationField";

export const DELETE_ACCOUNT_CONFIRMATION_PHRASE = "Delete my account";

type TwoFactorMethod = "recovery_code" | "totp";

interface DeleteAccountConfirmationDialogProps {
  readonly acknowledgeActiveNativeSubscription: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly isOpen: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: (input: DeleteAccountInput) => void;
  readonly requiresTwoFactor: boolean;
  readonly willCancelStripeSubscription: boolean;
}

function DeleteAccountTwoFactorFields({
  busy,
  code,
  method,
  onCodeChange,
  onToggleMethod,
}: {
  readonly busy: boolean;
  readonly code: string;
  readonly method: TwoFactorMethod;
  readonly onCodeChange: (value: string) => void;
  readonly onToggleMethod: () => void;
}) {
  const inputId = useId();
  const usingRecoveryCode = method === "recovery_code";

  return (
    <div className="delete-account-two-factor">
      <MiniAppField htmlFor={inputId}>
        <span>
          {usingRecoveryCode ? "Recovery code" : "Authenticator code"}
        </span>
        <MiniAppInput
          autoComplete="one-time-code"
          disabled={busy}
          id={inputId}
          inputMode={usingRecoveryCode ? "text" : "numeric"}
          onChange={(event) => onCodeChange(event.currentTarget.value)}
          placeholder={usingRecoveryCode ? "xxxxx-xxxxx" : "123456"}
          value={code}
        />
      </MiniAppField>
      <div>
        <MiniAppButton
          disabled={busy}
          onClick={onToggleMethod}
          type="button"
          variant="ghost"
        >
          {usingRecoveryCode ? "Use authenticator code" : "Use a recovery code"}
        </MiniAppButton>
      </div>
    </div>
  );
}

function DeleteAccountConfirmationDialogContent({
  acknowledgeActiveNativeSubscription,
  busy,
  error,
  onCancel,
  onConfirm,
  requiresTwoFactor,
  willCancelStripeSubscription,
}: Omit<DeleteAccountConfirmationDialogProps, "isOpen">) {
  const [confirmationText, setConfirmationText] = useState("");
  const [twoFactorCode, setTwoFactorCode] = useState("");
  const [twoFactorMethod, setTwoFactorMethod] =
    useState<TwoFactorMethod>("totp");
  const titleId = useId();
  const warningId = useId();
  const errorId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  const trimmedCode = twoFactorCode.trim();
  const canSubmit =
    isPhraseConfirmed(confirmationText, DELETE_ACCOUNT_CONFIRMATION_PHRASE) &&
    (!requiresTwoFactor || trimmedCode.length > 0) &&
    !busy;

  const handleEscape = useCallback(() => {
    if (!busy) onCancel();
  }, [busy, onCancel]);

  useModalEscapeAndFocusRestore(handleEscape, inputRef);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit) return;
    onConfirm({
      ...(acknowledgeActiveNativeSubscription
        ? { acknowledgeActiveNativeSubscription: true }
        : {}),
      ...(requiresTwoFactor
        ? { twoFactor: { code: trimmedCode, method: twoFactorMethod } }
        : {}),
    });
  };

  return (
    <MiniAppModalBackdrop
      layer="raised"
      onContextMenu={(event) => event.stopPropagation()}
      role="presentation"
    >
      <MiniAppModalPanel
        aria-describedby={warningId}
        aria-labelledby={titleId}
        aria-modal="true"
        role="dialog"
      >
        <MiniAppModalForm onSubmit={handleSubmit}>
          <h2 id={titleId}>Delete account permanently</h2>
          <MiniAppStatus id={warningId} tone="error">
            This permanently deletes your Tearleads account, personal
            organization data, active sessions, and local keys on this device.
            You cannot undo this or recover this account later.
            {willCancelStripeSubscription
              ? " Your active subscription will also be cancelled at the end of the current billing period."
              : ""}
          </MiniAppStatus>
          <PhraseConfirmationField
            describedBy={error ? `${warningId} ${errorId}` : warningId}
            disabled={busy}
            inputRef={inputRef}
            onChange={setConfirmationText}
            phrase={DELETE_ACCOUNT_CONFIRMATION_PHRASE}
            value={confirmationText}
          />
          {requiresTwoFactor && (
            <DeleteAccountTwoFactorFields
              busy={busy}
              code={twoFactorCode}
              method={twoFactorMethod}
              onCodeChange={setTwoFactorCode}
              onToggleMethod={() => {
                setTwoFactorCode("");
                setTwoFactorMethod((current) =>
                  current === "recovery_code" ? "totp" : "recovery_code",
                );
              }}
            />
          )}
          {error && (
            <MiniAppStatus id={errorId} role="alert" tone="error">
              {error}
            </MiniAppStatus>
          )}
          <MiniAppActions>
            <MiniAppButton disabled={busy} onClick={onCancel} type="button">
              Cancel
            </MiniAppButton>
            <MiniAppButton
              disabled={!canSubmit}
              loading={busy}
              type="submit"
              variant="danger"
            >
              {busy ? "Deleting account..." : "Delete Account Permanently"}
            </MiniAppButton>
          </MiniAppActions>
        </MiniAppModalForm>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

export function DeleteAccountConfirmationDialog({
  isOpen,
  ...props
}: DeleteAccountConfirmationDialogProps) {
  if (!isOpen) {
    return null;
  }
  return <DeleteAccountConfirmationDialogContent {...props} />;
}
