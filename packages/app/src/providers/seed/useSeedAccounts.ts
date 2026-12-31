import type { SeedAccountHost } from "@tearleads/app-domain/providers/seed/seedAccountHost";
import { useMemo } from "react";
import {
  useLegalTermsAgreement,
  useLegalTermsAgreementStore,
} from "../../identity/onboarding/legalTermsAgreement";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import { useAppHostConfig } from "../host/AppHostConfigProvider";
import { useDetectDeviceDescriptor } from "../host/useDetectDeviceDescriptor";
import { useIdentity } from "../identity/IdentityProvider";
import { identityLinkAppUrl } from "../identity-links/identityLinkAppUrl";
import { useLog } from "../logging/LogProvider";
import { createEngineBrowserSeedAccounts } from "./engineSeedAccounts";

/**
 * Whether the accounts a seed derives can run here: never on a host that
 * cannot sign them in, and not until the page agrees to the legal terms they
 * register under.
 */
export type SeedAccountsStatus = "unsupported" | "needs-legal-terms" | "ready";

export type SeedAccounts =
  | { readonly status: Exclude<SeedAccountsStatus, "ready"> }
  | {
      readonly status: "ready";
      /** One run's accounts, cancelled with the run. */
      readonly create: (signal: AbortSignal) => SeedAccountHost;
    };

/** Why derived accounts cannot run, by status. */
export const SEED_ACCOUNTS_BLOCKED_REASONS: Readonly<
  Record<Exclude<SeedAccountsStatus, "ready">, string>
> = {
  "needs-legal-terms":
    "Agree to the Privacy Policy and Terms of Service before seeding accounts.",
  unsupported: "This app cannot sign in seed accounts beside your own.",
};

/**
 * The accounts a manual seed derives from the signed-in owner's key, signed
 * in from this page. Each one registers under the legal terms the person on
 * this page agreed to, so they wait for that agreement.
 */
export function useSeedAccounts(): SeedAccounts {
  const {
    apiBaseUrl,
    createSeedAccountEngineClient,
    engineIdentityKeys,
    identityLinkWebUrl,
  } = useAppHostConfig();
  const engineClient = useIdentityEngineClient();
  const { signingFingerprint } = useIdentity();
  const pageAgreement = useLegalTermsAgreement().agreedVersion;
  const agreements = useLegalTermsAgreementStore();
  const detectDeviceDescriptor = useDetectDeviceDescriptor();
  const { log } = useLog();

  return useMemo((): SeedAccounts => {
    if (engineClient === null || createSeedAccountEngineClient === undefined) {
      return { status: "unsupported" };
    }
    // The page's agreement, or the one kept for this key from an earlier
    // visit; read again when either changes.
    const acceptedLegalTermsVersion =
      pageAgreement ?? agreements.agreedVersionFor(signingFingerprint);
    if (acceptedLegalTermsVersion === null) {
      return { status: "needs-legal-terms" };
    }
    const resolveIdentityLinkUrl = () =>
      identityLinkAppUrl({
        apiBaseUrl,
        configuredUrl: identityLinkWebUrl,
        currentHref: window.location.href,
      });
    return {
      create: (signal) =>
        createEngineBrowserSeedAccounts({
          acceptedLegalTermsVersion,
          apiBaseUrl,
          createEngineClient: createSeedAccountEngineClient,
          deriveIdentityKeys: engineIdentityKeys.derive,
          detectDeviceDescriptor,
          identityLinkUrl: resolveIdentityLinkUrl(),
          log,
          signal,
        }),
      status: "ready",
    };
  }, [
    agreements,
    apiBaseUrl,
    createSeedAccountEngineClient,
    detectDeviceDescriptor,
    engineClient,
    engineIdentityKeys,
    identityLinkWebUrl,
    log,
    pageAgreement,
    signingFingerprint,
  ]);
}
