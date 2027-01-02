import type { Locator, Page } from "@playwright/test";
import { agreeToLegalTerms, legalTermsAgreement } from "./legalTermsAgreement";

/** Labels the new identity's recovery key backup agreement. */
export const BACKUP_AGREEMENT_LABEL = /Type I agree to confirm/u;

/** Creates a first identity in `scope`, up to its recovery key backup. */
export async function nameFirstIdentity(scope: Locator | Page): Promise<void> {
  await scope
    .getByRole("button", { name: "Create new identity", exact: true })
    .first()
    .click();
  await agreeToLegalTerms(legalTermsAgreement(scope));
  const prompt = scope
    .getByRole("textbox", { name: "What should we call you?" })
    .first();
  await prompt.fill("Bob");
  await prompt.press("Enter");
}

/** Complete first-launch creation through the visible onboarding controls. */
export async function createFirstIdentity(page: Page): Promise<void> {
  await nameFirstIdentity(page);
  const agreement = page.getByLabel(BACKUP_AGREEMENT_LABEL).first();
  await agreement.fill("I agree");
  await agreement.press("Enter");
}
