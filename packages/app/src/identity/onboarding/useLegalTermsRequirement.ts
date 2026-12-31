import { useEffect, useMemo } from "react";
import { useCryptoSession } from "../../providers/crypto/CryptoSessionProvider";
import { useIdentity } from "../../providers/identity/IdentityProvider";
import {
  useLegalTermsAgreement,
  useLegalTermsAgreementStore,
} from "./legalTermsAgreement";
import {
  type LegalTermsRequirement,
  legalTermsRequirement,
} from "./legalTermsRequirement";

/**
 * The current identity's {@link LegalTermsRequirement}. For a restored key it
 * goes by the same account binding as the autopilot's sign-in, so the terms are
 * not asked for before this device's database says that the key has no account.
 * The page's agreement is kept for the current key, so the key needs none after
 * a relaunch.
 */
export function useLegalTermsRequirement(
  recovered: boolean,
): LegalTermsRequirement {
  const { localIdentityRestoredFingerprint, signingFingerprint } =
    useIdentity();
  const { accountBinding, userId } = useCryptoSession();
  const { agreedVersion } = useLegalTermsAgreement();
  const agreements = useLegalTermsAgreementStore();
  // Read again when the page agrees or the key changes; only an agreement the
  // page holds is kept, so nothing else changes the answer.
  const agreed = useMemo(
    () =>
      agreedVersion !== null ||
      agreements.agreedVersionFor(signingFingerprint) !== null,
    [agreedVersion, agreements, signingFingerprint],
  );

  useEffect(() => {
    if (agreedVersion !== null && signingFingerprint !== null) {
      agreements.keepFor(signingFingerprint);
    }
  }, [agreedVersion, agreements, signingFingerprint]);

  return legalTermsRequirement({
    accountBinding,
    agreed,
    hasAccount: userId !== null,
    identityRestored:
      signingFingerprint !== null &&
      localIdentityRestoredFingerprint === signingFingerprint,
    recovered,
  });
}
