import type { SeedAccountHost } from "@tearleads/app-domain/providers/seed/seedAccountHost";
import { useCallback, useMemo } from "react";
import {
  useLegalTermsAgreement,
  useLegalTermsAgreementStore,
} from "../../identity/legalTermsAgreement";
import { useAppHostConfig } from "../host/AppHostConfigProvider";
import { useDetectDeviceDescriptor } from "../host/useDetectDeviceDescriptor";
import { useIdentity } from "../identity/IdentityProvider";
import { identityLinkAppUrl } from "../identity-links/identityLinkAppUrl";
import { useLog } from "../logging/LogProvider";
import {
  createBrowserSeedAccounts,
  openSeedAccountDatabases,
} from "./browserSeedAccounts";

export interface SeedAccounts {
  /** Why seed accounts cannot run now; null when they can. */
  readonly blockedReason: string | null;
  /** Builds one run's accounts, or null when they cannot run. */
  readonly create: (signal: AbortSignal) => SeedAccountHost | null;
  /** Whether only the page's legal terms agreement stands in the way. */
  readonly needsLegalTerms: boolean;
  /** Whether this host can run seed accounts at all. */
  readonly supported: boolean;
}

/**
 * The accounts a manual seed derives from the signed-in owner's key, signed
 * in from this page. Each one registers under the legal terms the person on
 * this page agreed to, so they wait for that agreement.
 */
export function useSeedAccounts(): SeedAccounts {
  const hostConfig = useAppHostConfig();
  const { apiBaseUrl, createSeedAccountSQLiteRuntime, identityLinkWebUrl } =
    hostConfig;
  const { signingFingerprint } = useIdentity();
  const pageAgreement = useLegalTermsAgreement().agreedVersion;
  const agreements = useLegalTermsAgreementStore();
  // The page's agreement, or the one kept for this key from an earlier visit;
  // read again when either changes.
  const agreedVersion = useMemo(
    () => pageAgreement ?? agreements.agreedVersionFor(signingFingerprint),
    [agreements, pageAgreement, signingFingerprint],
  );
  const detectDeviceDescriptor = useDetectDeviceDescriptor();
  const { log } = useLog();
  const supported = createSeedAccountSQLiteRuntime !== undefined;
  const needsLegalTerms = supported && agreedVersion === null;
  const blockedReason = !supported
    ? "This app cannot sign in seed accounts beside your own."
    : needsLegalTerms
      ? "Agree to the Privacy Policy and Terms of Service before seeding accounts."
      : null;

  const create = useCallback(
    (signal: AbortSignal): SeedAccountHost | null => {
      if (!createSeedAccountSQLiteRuntime || agreedVersion === null) {
        return null;
      }
      return createBrowserSeedAccounts({
        acceptedLegalTermsVersion: agreedVersion,
        apiBaseUrl,
        detectDeviceDescriptor,
        identityLinkUrl: identityLinkAppUrl({
          apiBaseUrl,
          configuredUrl: identityLinkWebUrl,
          currentHref: window.location.href,
        }),
        log,
        openDatabase: openSeedAccountDatabases(createSeedAccountSQLiteRuntime),
        signal,
      });
    },
    [
      agreedVersion,
      apiBaseUrl,
      createSeedAccountSQLiteRuntime,
      detectDeviceDescriptor,
      identityLinkWebUrl,
      log,
    ],
  );

  return useMemo(
    () => ({ blockedReason, create, needsLegalTerms, supported }),
    [blockedReason, create, needsLegalTerms, supported],
  );
}
