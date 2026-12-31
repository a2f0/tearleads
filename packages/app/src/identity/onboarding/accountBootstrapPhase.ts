import { LEGAL_TERMS_VERSION } from "@tearleads/validators/legalTerms";
import type { SystemBootstrapStatus } from "../../providers/system-bootstrap/systemBootstrapMachine";
import type { AutoProvisioningStep } from "../autoProvisioningStatus";
import type { IdentityOnboardingState } from "./identityOnboardingMachine";
import type { LegalTermsRequirement } from "./legalTermsRequirement";

/**
 * Where the current account stands on its way to a signed-in session.
 *
 * - `signed-in`: authenticated.
 * - `restoring-session`: a stored identity or session is still loading.
 * - `creating-identity`: the autopilot is deriving a new identity key pair.
 * - `choosing-identity`: a fresh device offers creation or recovery.
 * - `accepting-terms`: creation, or a new identity's registration, waits for
 *   the person to agree to the Privacy Policy and Terms of Service.
 * - `naming-account`: creation or a previously pending registration awaits a name.
 * - `entering-passphrase`: the user can paste their recovery passphrase or scan
 *   its QR code.
 * - `confirming-backup`: a created identity waits for the user to back up its
 *   recovery key and agree that they have.
 * - `restoring-identity`: the app is importing the recovered keys.
 * - `creating-account`: the autopilot is registering a new identity.
 * - `signing-in`: the autopilot is logging a restored identity, or a paired
 *   install, back in.
 * - `signed-out`: nothing is in flight; the user has to act.
 */
export type AccountBootstrapPhase =
  | "signed-in"
  | "restoring-session"
  | IdentityOnboardingState["status"]
  | "creating-account"
  | "signing-in"
  | "signed-out";

export interface AccountBootstrapInput {
  readonly onboardingPhase?: IdentityOnboardingState["status"] | undefined;
  /** The autopilot holds this identity's registration for the user's name. */
  readonly awaitingAccountName: boolean;
  readonly autoGenerateIdentity: boolean;
  readonly autoProvisioningEnabled: boolean;
  readonly autoRegisterIdentity: boolean;
  /** "error" once the local database gave up booting (retries exhausted). */
  readonly databaseFailed: boolean;
  /**
   * The install holds this identity without its root signing key (it was
   * paired), so it never registers: the autopilot signs it in with its device
   * key, without waiting for bootstrap, the legal terms, or a name.
   */
  readonly deviceKeyOnly?: boolean | undefined;
  readonly generation: AutoProvisioningStep["status"];
  readonly hasSigningKey: boolean;
  readonly identityDestroyed: boolean;
  readonly identityRestored: boolean;
  readonly identityTransitionInFlight: boolean;
  readonly isAuthenticated: boolean;
  readonly isLocked: boolean;
  /**
   * Whether the autopilot holds this identity's registration for the legal
   * terms, or while it reads whether the device already binds the key.
   */
  readonly legalTerms: LegalTermsRequirement;
  /**
   * True when this install knows its account and has no device keys for it. The
   * autopilot adds it only after its recovery phrase was entered, so the page
   * has to offer that.
   */
  readonly lacksDeviceKeys?: boolean | undefined;
  readonly localIdentityRestoreSettled: boolean;
  /**
   * True when registration committed `userId` before the account's first
   * sign-in completed, so the autopilot will still finish signing in.
   */
  readonly pendingInitialSignIn?: boolean | undefined;
  readonly registration: AutoProvisioningStep["status"];
  readonly sessionRestoreSettled: boolean;
  readonly systemBootstrapStatus: SystemBootstrapStatus;
  /** Set once this identity has signed in on this device, even if now signed out. */
  readonly userId: string | null;
}

/**
 * Pure derivation so every surface reads the same answer. A provisioning
 * phase is only reported while something will actually advance it: the
 * autopilot is armed for this runtime, has not failed, and the user has not
 * opted out (a destroyed key pair, or an explicit log out, which keeps the
 * user id and so stops the autopilot from re-registering).
 */
export function resolveAccountBootstrapPhase(
  input: AccountBootstrapInput,
): AccountBootstrapPhase {
  if (input.isAuthenticated) {
    return "signed-in";
  }
  // The keyring lock screen owns this state; signed-out surfaces stay passive.
  if (input.isLocked) {
    return "signed-out";
  }
  // Active onboarding (creating/restoring keys, confirming recovery-key backup,
  // or pairing) does not wait on the local database; a background database boot
  // error or retry must not unmount onboarding out from under the user.
  if (input.onboardingPhase) {
    return input.onboardingPhase;
  }
  // A database that gave up booting stalls every later step (bootstrap waits
  // on it, so registration never starts), so nothing is in flight either.
  if (input.databaseFailed) {
    return "signed-out";
  }
  if (input.identityTransitionInFlight || !input.localIdentityRestoreSettled) {
    return "restoring-session";
  }
  // Keys become visible before generation finishes storing the identity.
  if (input.autoProvisioningEnabled && input.generation === "running") {
    return "creating-identity";
  }
  if (!input.hasSigningKey) {
    return input.autoProvisioningEnabled &&
      input.autoGenerateIdentity &&
      input.generation !== "failed" &&
      !input.identityDestroyed
      ? "creating-identity"
      : "signed-out";
  }
  if (!input.sessionRestoreSettled) {
    return "restoring-session";
  }
  return registrationPhase(input);
}

/** The phase for an identity with no account yet. */
function unregisteredPhase(
  input: AccountBootstrapInput,
  stalled: boolean,
): AccountBootstrapPhase {
  // Registration records the agreement, so it waits for it, and then for the
  // name, whatever an earlier run (say, for another identity before a switch
  // back) or bootstrap reported. Onboarding asks in the same order.
  if (input.legalTerms === "required") {
    return "accepting-terms";
  }
  // Only a key this device stored can already have an account, and it signs
  // back in unless the device's binding says otherwise.
  if (input.legalTerms === "checking") {
    return stalled ? "signed-out" : "signing-in";
  }
  if (input.awaitingAccountName) {
    return "naming-account";
  }
  if (stalled || input.lacksDeviceKeys) {
    return "signed-out";
  }
  return input.identityRestored ? "signing-in" : "creating-account";
}

/** The phase once the signing key and the session restore have settled. */
function registrationPhase(
  input: AccountBootstrapInput,
): AccountBootstrapPhase {
  const autoRegistering =
    input.autoProvisioningEnabled && input.autoRegisterIdentity;
  // Registration stores the user id before its login lands, so an in-flight
  // run outranks the user-id check below.
  if (autoRegistering && input.registration === "running") {
    return input.identityRestored || input.deviceKeyOnly
      ? "signing-in"
      : "creating-account";
  }
  if (!autoRegistering) {
    return "signed-out";
  }
  const stalled =
    input.registration === "failed" || input.systemBootstrapStatus === "error";
  if (input.userId !== null) {
    return input.pendingInitialSignIn && !stalled ? "signing-in" : "signed-out";
  }
  if (input.deviceKeyOnly) {
    return input.registration === "failed" ? "signed-out" : "signing-in";
  }
  return unregisteredPhase(input, stalled);
}

type AccountBootstrapProgressPhase = Exclude<
  AccountBootstrapPhase,
  "signed-in" | "signed-out"
>;

export interface AccountBootstrapCopy {
  readonly description: string;
  readonly phase: AccountBootstrapProgressPhase;
  readonly title: string;
}

export const LEGAL_TERMS_EFFECTIVE_DATE = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "long",
  timeZone: "UTC",
  year: "numeric",
}).format(new Date(`${LEGAL_TERMS_VERSION}T00:00:00Z`));

const ACCOUNT_BOOTSTRAP_COPY: {
  readonly [Phase in AccountBootstrapProgressPhase]: AccountBootstrapCopy & {
    readonly phase: Phase;
  };
} = {
  "accepting-terms": {
    title: "Review our terms",
    description: `Read the Terms of Service and Privacy Policy, effective ${LEGAL_TERMS_EFFECTIVE_DATE}. Your account is created only once you agree to them.`,
    phase: "accepting-terms",
  },
  "choosing-identity": {
    title: "Set up your identity",
    description:
      "Create an identity or restore one with your recovery passphrase or its QR code.",
    phase: "choosing-identity",
  },
  "confirming-backup": {
    title: "Back up your recovery key",
    description:
      "Anyone with this key can decrypt your data and impersonate you, and it is the only way to restore this identity. Save it somewhere safe before continuing, clear any temporary copy or download afterward, and note password managers may sync it.",
    phase: "confirming-backup",
  },
  "entering-passphrase": {
    title: "Restore your identity",
    description:
      "Paste your recovery passphrase or scan its QR code to use this identity on this device.",
    phase: "entering-passphrase",
  },
  "restoring-identity": {
    title: "Restoring your identity",
    description: "Recovering your keys from your passphrase.",
    phase: "restoring-identity",
  },
  "creating-account": {
    description:
      "Registering your identity and setting up your personal organization.",
    phase: "creating-account",
    title: "Creating your account",
  },
  "creating-identity": {
    description:
      "Generating the keys that identify you. This happens once per device.",
    phase: "creating-identity",
    title: "Creating your identity",
  },
  "naming-account": {
    description:
      "This is encrypted and only visible to members you add to your organization.",
    phase: "naming-account",
    title: "What should we call you?",
  },
  "pairing-device": {
    description:
      "Scan this QR code from a signed-in Tearleads device, or paste the pairing code there.",
    phase: "pairing-device",
    title: "Pair this device",
  },
  "restoring-session": {
    description: "Loading your identity and session from this device.",
    phase: "restoring-session",
    title: "Restoring your session",
  },
  "signing-in": {
    description: "Proving ownership of your identity to the server.",
    phase: "signing-in",
    title: "Signing you in",
  },
};

/**
 * The backup agreement's copy, shared by onboarding and the Identity Manager
 * prompt that follows creating another identity.
 */
export const RECOVERY_KEY_BACKUP_COPY =
  ACCOUNT_BOOTSTRAP_COPY["confirming-backup"];

/** Progress copy for a bootstrapping phase, or null once nothing is in flight. */
export function accountBootstrapCopy(
  phase: AccountBootstrapPhase,
): AccountBootstrapCopy | null {
  return phase === "signed-in" || phase === "signed-out"
    ? null
    : ACCOUNT_BOOTSTRAP_COPY[phase];
}
