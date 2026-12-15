import {
  test as base,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";
import { BACKUP_AGREEMENT_LABEL } from "./createFirstIdentity";
import { agreeToLegalTerms, legalTermsAgreement } from "./legalTermsAgreement";

export { expect };

const ACCOUNT_NAME = "Bob";
const handlers = new WeakMap<Page, Promise<void>>();

/** Answers a text prompt, then hands focus back to whatever held it. */
async function answerPrompt(
  page: Page,
  prompt: Locator,
  answer: string,
): Promise<void> {
  const focused = await page.evaluateHandle(() => document.activeElement);
  await prompt.fill(answer);
  await prompt.press("Enter");
  await focused.evaluate((element) => {
    if (element instanceof HTMLElement && element.isConnected) {
      element.focus();
    }
  });
  await focused.dispose();
}

/**
 * Fresh profiles wait for a choice, agreement to the legal terms, and a name
 * before creating an identity, then for the agreement that its recovery key
 * is backed up; the demo waits for the legal terms before its panes start. Playwright
 * handles each prompt when it appears before an action or an auto-waiting
 * assertion, so specs read as if they were already answered.
 */
function answerAccountNamePrompt(page: Page): Promise<void> {
  let handler = handlers.get(page);
  if (!handler) {
    handler = (async () => {
      await page.addLocatorHandler(
        page
          .getByRole("button", { name: "Create new identity", exact: true })
          .first(),
        async (button) => {
          await button.click();
        },
      );
      await page.addLocatorHandler(
        legalTermsAgreement(page),
        agreeToLegalTerms,
      );
      await page.addLocatorHandler(
        page.getByRole("textbox", { name: "What should we call you?" }).first(),
        async (prompt) => {
          await answerPrompt(page, prompt, ACCOUNT_NAME);
          // Key derivation finishes asynchronously before the backup-agreement
          // prompt and Pair Device tray item mount in the same commit. Wait for
          // that commit before returning so the intercepted action cannot click
          // into the mid-onboarding tray layout shift, while still returning
          // promptly for pending-registration flows that skip backup confirmation.
          const agreement = page.getByLabel(BACKUP_AGREEMENT_LABEL).first();
          const pairDevice = page
            .getByRole("button", { name: "Pair Device" })
            .first();
          await agreement
            .or(pairDevice)
            .first()
            .waitFor({ state: "visible", timeout: 15_000 });
          if (await agreement.isVisible()) {
            await answerPrompt(page, agreement, "I agree");
            await agreement.waitFor({ state: "hidden", timeout: 15_000 });
          }
        },
      );
      // Still handle backup agreements that appear without a preceding name
      // prompt (for example after a reload mid-onboarding).
      await page.addLocatorHandler(
        page.getByLabel(BACKUP_AGREEMENT_LABEL).first(),
        (agreement) => answerPrompt(page, agreement, "I agree"),
      );
    })();
    handlers.set(page, handler);
  }
  return handler;
}

/** Playwright's `test`, answering the first-launch name prompt on every page. */
export const test = base.extend({
  context: async ({ context }, use) => {
    context.on("page", (page) => void answerAccountNamePrompt(page));
    await use(context);
  },
  page: async ({ page }, use) => {
    await answerAccountNamePrompt(page);
    await use(page);
  },
});
