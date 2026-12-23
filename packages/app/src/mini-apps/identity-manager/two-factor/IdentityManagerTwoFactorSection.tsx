import type { PropsWithChildren } from "react";
import {
  MiniAppButton,
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
  MiniAppToolbar,
} from "../../../components/mini-app/MiniAppLayout";
import type { useIdentityManager } from "../IdentityManagerController";
import { IdentityManagerSignInGate } from "../panels/IdentityManagerSignInGate";
import { TwoFactorRecoveryCodesView } from "../recovery-codes/TwoFactorRecoveryCodesView";
import { useUnsavedRecoveryCodes } from "../recovery-codes/useUnsavedRecoveryCodes";
import { TwoFactorOnView } from "./TwoFactorOnView";
import { TwoFactorSetupView } from "./TwoFactorSetupView";
import { type TwoFactorPanel, useTwoFactorPanel } from "./useTwoFactorPanel";
import "./TwoFactor.css";

const TITLE = "Two-Factor";

function requiredByMessage(count: number): string {
  return count === 1
    ? "An organization you belong to requires two-factor authentication. Set it up to use that organization again."
    : `${count} organizations you belong to require two-factor authentication. Set it up to use them again.`;
}

function TwoFactorPanelBody({
  canEnable,
  panel,
}: {
  readonly canEnable: boolean;
  readonly panel: TwoFactorPanel;
}) {
  const { busy, state } = panel;
  switch (state.status) {
    case "loading":
      return <MiniAppStatus role="status">Loading...</MiniAppStatus>;
    case "failed":
      return (
        <>
          <MiniAppStatus role="alert" tone="error">
            {state.message}
          </MiniAppStatus>
          <MiniAppToolbar wrap>
            <MiniAppButton onClick={() => void panel.retry()} type="button">
              Try again
            </MiniAppButton>
          </MiniAppToolbar>
        </>
      );
    case "off":
      return (
        <>
          {state.requiredByOrganizationIds.length > 0 && (
            <MiniAppStatus role="alert" tone="error">
              {requiredByMessage(state.requiredByOrganizationIds.length)}
            </MiniAppStatus>
          )}
          <MiniAppStatus>
            Two-factor authentication asks for a code from an authenticator app
            each time this identity signs in on a new device.
          </MiniAppStatus>
          {!canEnable && (
            <MiniAppStatus>
              Turning on two-factor authentication requires a device with your
              recovery phrase.
            </MiniAppStatus>
          )}
          <MiniAppToolbar wrap>
            <MiniAppButton
              disabled={!canEnable}
              loading={busy === "setup"}
              onClick={() => void panel.beginSetup()}
              type="button"
            >
              {busy === "setup" ? "Starting..." : "Set up"}
            </MiniAppButton>
          </MiniAppToolbar>
        </>
      );
    case "setting-up":
      return (
        <TwoFactorSetupView
          busy={busy === "enable"}
          onCancel={panel.cancelSetup}
          onEnable={(code, rememberDevice) =>
            void panel.enable(code, rememberDevice)
          }
          setup={state.setup}
        />
      );
    case "on":
      return (
        <TwoFactorOnView
          busy={busy}
          current={state.current}
          onDisable={panel.disable}
          onRegenerate={panel.regenerate}
        />
      );
  }
}

function TwoFactorSectionFrame({ children }: PropsWithChildren) {
  return (
    <MiniAppSection>
      <MiniAppSectionHeading>
        <h2>{TITLE}</h2>
      </MiniAppSectionHeading>
      {children}
    </MiniAppSection>
  );
}

function SignedInTwoFactorSection({
  canEnable,
}: {
  readonly canEnable: boolean;
}) {
  const panel = useTwoFactorPanel();
  return (
    <TwoFactorSectionFrame>
      {panel.error && (
        <MiniAppStatus role="alert" tone="error">
          {panel.error}
        </MiniAppStatus>
      )}
      <TwoFactorPanelBody canEnable={canEnable} panel={panel} />
    </TwoFactorSectionFrame>
  );
}

export function IdentityManagerTwoFactorSection({
  model,
}: {
  readonly model: ReturnType<typeof useIdentityManager>;
}) {
  const { confirmSaved, recoveryCodes } = useUnsavedRecoveryCodes();
  // Before the sign-in gate: turning two-factor on can end the session.
  if (recoveryCodes) {
    return (
      <TwoFactorSectionFrame>
        <TwoFactorRecoveryCodesView
          onDone={confirmSaved}
          recoveryCodes={recoveryCodes}
        />
      </TwoFactorSectionFrame>
    );
  }
  if (!model.canManageSessions) {
    return (
      <IdentityManagerSignInGate
        message="Log in to manage two-factor authentication."
        model={model}
        title={TITLE}
      />
    );
  }
  return (
    <SignedInTwoFactorSection
      canEnable={model.identity.signingKeyPair !== null}
    />
  );
}
