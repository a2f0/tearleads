import { useAccountBootstrapProgress } from "../../identity/onboarding/useAccountBootstrapProgress";
import { useAuthenticateAction } from "../../identity/useAuthenticateAction";
import { MiniAppButton, MiniAppStatus } from "../mini-app/MiniAppLayout";
import { TwoFactorSignInForm } from "./TwoFactorSignInForm";

export function IdentityLinkSignIn() {
  const progress = useAccountBootstrapProgress();
  const {
    addDeviceLabel,
    authenticate,
    authenticating,
    error,
    twoFactorPrompt,
  } = useAuthenticateAction();
  // The progress takes the Sign in button's place, spinner inside the button,
  // so the surrounding form does not shift or gain a stray status line.
  if (progress) {
    return (
      <>
        <MiniAppButton loading title={progress.description} type="button">
          {progress.title}...
        </MiniAppButton>
        <MiniAppStatus className="mini-app-status-announcement" role="status">
          {progress.title}...
        </MiniAppStatus>
      </>
    );
  }
  return (
    <>
      {error && (
        <MiniAppStatus role="alert" tone="error">
          {error}
        </MiniAppStatus>
      )}
      {twoFactorPrompt ? (
        <TwoFactorSignInForm
          authenticate={authenticate}
          authenticating={authenticating}
        />
      ) : (
        <MiniAppButton
          disabled={authenticating}
          onClick={() => void authenticate()}
          type="button"
        >
          {authenticating ? "Signing in..." : (addDeviceLabel ?? "Sign in")}
        </MiniAppButton>
      )}
    </>
  );
}
