import { legalContactDetails } from "@tearleads/ui/legal";
import { LEGAL_DOCUMENT_URLS } from "@tearleads/validators/legalTerms";
import { LEGAL_TERMS_EFFECTIVE_DATE } from "../../identity/onboarding/accountBootstrapPhase";

const DOCUMENTATION_URL = new URL(
  "/docs/",
  new URL(LEGAL_DOCUMENT_URLS.termsOfService).origin,
).href;

/**
 * Persistent access to the published Privacy Policy, Terms of Service,
 * documentation, and support mailbox after onboarding completes.
 */
export function LegalSupportSettings() {
  return (
    <fieldset className="app-settings-group">
      <legend>Legal &amp; Support</legend>
      <ul className="app-settings-links">
        <li>
          <a
            className="app-settings-link"
            href={LEGAL_DOCUMENT_URLS.privacyPolicy}
            rel="noopener noreferrer"
            target="_blank"
          >
            Privacy Policy
          </a>
        </li>
        <li>
          <a
            className="app-settings-link"
            href={LEGAL_DOCUMENT_URLS.termsOfService}
            rel="noopener noreferrer"
            target="_blank"
          >
            Terms of Service
          </a>
        </li>
        <li>
          <a
            className="app-settings-link"
            href={DOCUMENTATION_URL}
            rel="noopener noreferrer"
            target="_blank"
          >
            Documentation
          </a>
        </li>
        <li>
          <a
            className="app-settings-link"
            href={`mailto:${legalContactDetails.email}`}
          >
            Support ({legalContactDetails.email})
          </a>
        </li>
      </ul>
      <p className="app-settings-hint">
        {legalContactDetails.operator} · Terms effective{" "}
        {LEGAL_TERMS_EFFECTIVE_DATE}
      </p>
    </fieldset>
  );
}
