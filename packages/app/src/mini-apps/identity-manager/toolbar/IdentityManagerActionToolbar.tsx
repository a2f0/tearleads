import {
  MiniAppButton,
  MiniAppStatus,
  MiniAppToolbar,
} from "../../../components/mini-app/MiniAppLayout";

export type IdentityBusyState =
  "authenticate" | "generate" | "register" | "transition" | null;

export interface IdentityActionToolbarProps {
  /** Replaces "Login" when signing in adds this install to the account. */
  readonly addDeviceLabel: string | null;
  readonly canAuthenticate: boolean;
  readonly canGenerateKey: boolean;
  readonly canRegisterCurrentIdentity: boolean;
  readonly generateKey: () => void;
  readonly handleAuthenticate: () => Promise<void>;
  readonly handleDestroyKeyPair: () => void;
  readonly handleRegisterIdentity: () => Promise<void>;
  readonly hasSigningKeyPair: boolean;
  readonly identityBusy: IdentityBusyState;
}

export function IdentityActionToolbar({
  addDeviceLabel,
  canAuthenticate,
  canGenerateKey,
  canRegisterCurrentIdentity,
  generateKey,
  handleAuthenticate,
  handleRegisterIdentity,
  hasSigningKeyPair,
  identityBusy,
}: IdentityActionToolbarProps) {
  return (
    <MiniAppToolbar wrap>
      {canGenerateKey && !hasSigningKeyPair && (
        <MiniAppButton disabled={identityBusy !== null} onClick={generateKey}>
          {identityBusy === "generate" ? "Generating..." : "Generate Key Pair"}
        </MiniAppButton>
      )}
      {canRegisterCurrentIdentity && (
        <MiniAppButton
          disabled={identityBusy !== null}
          onClick={() => void handleRegisterIdentity()}
        >
          {identityBusy === "register" ? "Registering..." : "Register"}
        </MiniAppButton>
      )}
      {canAuthenticate && (
        <MiniAppButton
          disabled={identityBusy !== null}
          onClick={() => void handleAuthenticate()}
        >
          {/* A sign-in can wait on the local database, so it says it runs. */}
          {identityBusy === "authenticate"
            ? "Logging in..."
            : (addDeviceLabel ?? "Login")}
        </MiniAppButton>
      )}
    </MiniAppToolbar>
  );
}

/**
 * Destroying the key pair stands apart from the routine actions above it, in
 * the danger color, with a line saying what it does.
 */
export function IdentityDestroyKeyPair({
  disabled,
  onDestroy,
}: {
  disabled: boolean;
  onDestroy: () => void;
}) {
  return (
    <div className="identity-manager-danger-zone">
      <div className="identity-manager-danger-zone-copy">
        <strong>Destroy this identity on this device</strong>
        <MiniAppStatus as="span">
          Removes its keys from this device. Only your recovery phrase can
          restore it.
        </MiniAppStatus>
      </div>
      <MiniAppButton disabled={disabled} onClick={onDestroy} variant="danger">
        Destroy Key Pair
      </MiniAppButton>
    </div>
  );
}
