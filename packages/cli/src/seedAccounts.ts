import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/continuity";
import type { SeedAccountHost } from "@tearleads/app-domain/seed";
import type { LegalTermsAgreement } from "./legalTerms";
import { registerAccount } from "./registerAccount";
import { withSession } from "./session";
import type { Tracer } from "./trace";

/**
 * The accounts a seed derives from the owner's key, each signed in over an
 * in-memory native database that is discarded when its session ends.
 */
export function cliSeedAccounts(input: {
  /** Agrees to the legal terms for each account it creates. */
  readonly agreeToLegalTerms: LegalTermsAgreement;
  readonly apiBaseUrl: string;
  readonly tracer: Tracer;
}): SeedAccountHost {
  const { agreeToLegalTerms, apiBaseUrl, tracer } = input;
  return {
    identityLinkUrl: apiBaseUrl,
    registerAccount: (recoveryKey) =>
      registerAccount({ agreeToLegalTerms, apiBaseUrl, recoveryKey, tracer }),
    withSession: (recoveryKey, work) =>
      withSession(
        {
          apiBaseUrl,
          automaticSessionRenewal: false,
          documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
          recoveryKey,
          tracer,
        },
        work,
      ),
  };
}
