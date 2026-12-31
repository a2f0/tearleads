import type { KnownAccount } from "../../providers/crypto/useKnownAccount";

/**
 * Whether the current identity's registration waits for the person to agree
 * to the legal terms. Registration records the agreed revision, so a new
 * account needs it. An identity that already has one does not: one this
 * device already binds to an account (say, its session was never stored
 * before a reload) only signs back in. Neither does one recovered from its
 * passphrase, which the autopilot only signs in, though a manual Register
 * asks it (see `useRegisterCurrentIdentity`), since it may never have had one.
 */
export type LegalTermsRequirement =
  /** Registration waits for the agreement, which the person is asked for. */
  | "required"
  /** Neither asked for nor registering until the device's binding is read. */
  | "checking"
  /** Agreed, or nothing the autopilot runs would record an agreement. */
  | "not-required";

export interface LegalTermsRequirementInput
  extends Pick<KnownAccount, "accountBinding"> {
  readonly agreed: boolean;
  /** The current session already names an account, so it will only sign in. */
  readonly hasAccount?: boolean | undefined;
  /** The current key came from this device's storage, not this page. */
  readonly identityRestored: boolean;
  readonly recovered: boolean;
}

export function legalTermsRequirement(
  input: LegalTermsRequirementInput,
): LegalTermsRequirement {
  if (input.agreed || input.recovered || input.hasAccount) {
    return "not-required";
  }
  // A key made on this page has never been bound to an account.
  if (!input.identityRestored) return "required";
  if (input.accountBinding === "bound") return "not-required";
  return input.accountBinding === "unbound" ? "required" : "checking";
}
