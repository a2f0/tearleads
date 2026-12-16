/**
 * The API refused a registration because the legal terms revision it carried
 * is no longer the current one: the client showed its user an earlier
 * revision. Nothing was registered; once the client shows the current
 * revision (an installed app, by updating) and its user agrees, registering
 * again can succeed.
 */
export class LegalTermsOutdatedError extends Error {
  constructor(readonly acceptedLegalTermsVersion: string) {
    super(
      `The Privacy Policy and Terms of Service have changed since the revision of ${acceptedLegalTermsVersion} that this client shows. Update it to review and agree to the current revision, then register again.`,
    );
    this.name = "LegalTermsOutdatedError";
  }
}
