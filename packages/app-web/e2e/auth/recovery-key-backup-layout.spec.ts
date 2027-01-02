import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  BACKUP_AGREEMENT_LABEL,
  nameFirstIdentity,
} from "../createFirstIdentity";
import { boxOf, overflowOf, waitForFonts } from "../domMeasure";
import { openIdentityManagerWindow } from "../windowedDesktop";

/*
 * The prompt a new identity backs up its recovery key in, laid out by the
 * width of the pane that shows it. A phone held upright stacks the copy, the
 * backup menu, what it reveals, and the agreement; anything wider sets the
 * copy, the menu, and the agreement beside a frame that holds the revealed
 * passphrase.
 *
 * Measured from what the browser draws: stacked, revealing the key pushed the
 * agreement and the Continue button below a tablet's or a desktop's screen.
 */

/** The prompt's parts, found inside its own box within `scope`. */
async function findPrompt(page: Page, scope: Locator | Page = page) {
  const panel = scope.locator(".recovery-key-backup-confirmation").first();
  const agreement = panel.getByLabel(BACKUP_AGREEMENT_LABEL);
  await expect(agreement).toBeVisible({ timeout: 30_000 });
  await waitForFonts(page);
  const menu = panel.getByRole("list", { name: "Recovery key actions" });
  return {
    agreement,
    continueButton: panel.getByRole("button", { name: "Continue" }),
    firstRow: menu.getByRole("button").first(),
    frame: panel.locator(".recovery-key-revealed"),
    menu,
    panel,
    passphrase: panel.getByRole("textbox", { name: "Passphrase", exact: true }),
    placeholder: panel.getByText("Choose View to show your recovery key here."),
    status: panel.getByText("Recovery key revealed."),
    title: panel.getByRole("heading", { name: "Back up your recovery key" }),
  };
}

type Prompt = Awaited<ReturnType<typeof findPrompt>>;

/** Creates a new identity in `scope` up to its backup prompt. */
async function createIdentityToPrompt(page: Page, scope: Locator | Page) {
  await nameFirstIdentity(scope);
  return findPrompt(page, scope);
}

/** A new identity's backup prompt, in Identity Manager. */
async function openPrompt(page: Page): Promise<Prompt> {
  await page.goto("/app/identity-manager/recovery-key");
  return createIdentityToPrompt(page, page);
}

/** Shows the passphrase directly, without a confirmation modal or QR code. */
async function revealKey(page: Page, prompt: Prompt) {
  await expect(
    prompt.panel.getByRole("button", { name: "QR Code for Recovery Key" }),
  ).toHaveCount(0);
  await prompt.panel.getByRole("button", { name: "View Recovery Key" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(prompt.passphrase).toBeVisible();
}

/** `inner` lies within `outer`'s box, borders allowed for. */
async function expectWithin(inner: Locator, outer: Locator) {
  const drawn = await boxOf(inner);
  const frame = await boxOf(outer);
  expect(drawn.left).toBeGreaterThanOrEqual(frame.left);
  expect(drawn.right).toBeLessThanOrEqual(frame.right);
  expect(drawn.top).toBeGreaterThanOrEqual(frame.top);
}

/** The copy, the menu, and the agreement sit left of the revealed key's
 *  frame, which runs at least the column's height. */
async function expectSideBySide(prompt: Prompt) {
  const frame = await boxOf(prompt.frame);
  const title = await boxOf(prompt.title);
  const menu = await boxOf(prompt.menu);
  const continueButton = await boxOf(prompt.continueButton);
  expect(title.right).toBeLessThanOrEqual(frame.left);
  expect(menu.right).toBeLessThanOrEqual(frame.left);
  expect(continueButton.right).toBeLessThanOrEqual(frame.left);
  expect(menu.top).toBeGreaterThan(title.bottom);
  expect(continueButton.top).toBeGreaterThan(menu.bottom);
  expect(frame.top).toBeLessThanOrEqual(title.top);
  expect(frame.bottom).toBeGreaterThanOrEqual(continueButton.bottom);
}

/** Where the menu's first row and the agreement sit, from the frame's top,
 *  so a prompt that scrolls as a whole measures the same scrolled or not. */
async function columnOffsets(prompt: Prompt) {
  const frame = await boxOf(prompt.frame);
  return {
    agreement: (await boxOf(prompt.agreement)).top - frame.top,
    frameHeight: frame.height,
    row: (await boxOf(prompt.firstRow)).top - frame.top,
  };
}

/**
 * Before anything is revealed the frame says what it is for. Revealed, the
 * passphrase and the status saying so fill the frame, which keeps its size.
 * The agreement stays where it was, and so does the row just chosen, which
 * stays under the pointer.
 */
async function expectRevealFillsFrame(page: Page, prompt: Prompt) {
  await expect(prompt.placeholder).toBeVisible();
  await expectWithin(prompt.placeholder, prompt.frame);
  const before = await columnOffsets(prompt);

  await revealKey(page, prompt);

  await expect(prompt.placeholder).toBeHidden();
  await expectWithin(prompt.status, prompt.frame);
  await expectWithin(prompt.passphrase, prompt.frame);
  // The whole passphrase shows, not its first few lines.
  expect(await overflowOf(prompt.passphrase)).toBeLessThanOrEqual(0);
  const after = await columnOffsets(prompt);
  expect(after.frameHeight).toBeCloseTo(before.frameHeight, 0);
  expect(after.row).toBeCloseTo(before.row, 0);
  expect(after.agreement).toBeCloseTo(before.agreement, 0);
  await expectSideBySide(prompt);
}

test.describe("phone", () => {
  test.use({ viewport: { height: 844, width: 390 } });

  test("stacks the revealed key between the menu and the agreement", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const prompt = await openPrompt(page);
    // Stacked, the revealed key needs no frame, so nothing stands in for it.
    await expect(prompt.placeholder).toBeHidden();
    const title = await boxOf(prompt.title);
    expect((await boxOf(prompt.menu)).top).toBeGreaterThan(title.bottom);

    await revealKey(page, prompt);
    const menu = await boxOf(prompt.menu);
    const passphrase = await boxOf(prompt.passphrase);
    expect(passphrase.top).toBeGreaterThan(menu.bottom);
    expect((await boxOf(prompt.agreement)).top).toBeGreaterThan(
      passphrase.bottom,
    );
    expect(await overflowOf(prompt.passphrase)).toBeLessThanOrEqual(0);
  });
});

test.describe("upright tablet", () => {
  test.use({ viewport: { height: 1180, width: 820 } });

  // Stacked, the revealed key ran the agreement past an upright tablet's
  // screen; side by side, the whole prompt fits it.
  test("sets the revealed key beside the agreement", async ({ page }) => {
    test.setTimeout(60_000);
    const prompt = await openPrompt(page);
    await expectSideBySide(prompt);
    await expectRevealFillsFrame(page, prompt);
    expect(await overflowOf(prompt.panel)).toBeLessThanOrEqual(0);
    await expect(prompt.continueButton).toBeInViewport();
  });
});

test.describe("desktop", () => {
  test.use({ viewport: { height: 800, width: 1280 } });

  test("sets the revealed key beside the agreement", async ({ page }) => {
    test.setTimeout(60_000);
    const prompt = await openPrompt(page);
    await expectSideBySide(prompt);
    await expectRevealFillsFrame(page, prompt);
    expect(await overflowOf(prompt.panel)).toBeLessThanOrEqual(0);
    await expect(prompt.title).toBeInViewport();
    await expect(prompt.continueButton).toBeInViewport();
  });
});

test.describe("desktop window", () => {
  test.use({ viewport: { height: 900, width: 1440 } });

  // A window is narrower and shorter than the screen it sits on: the layout
  // follows the window, not the screen.
  test("sets the revealed key beside the agreement", async ({ page }) => {
    test.setTimeout(60_000);
    const window = await openIdentityManagerWindow(page);
    const prompt = await createIdentityToPrompt(page, window);
    await expectSideBySide(prompt);
    await expectRevealFillsFrame(page, prompt);
    await expect(prompt.continueButton).toBeInViewport();
  });
});

test.describe("phone on its side", () => {
  test.use({ viewport: { height: 375, width: 667 } });

  // Too short for the column, so the prompt scrolls as a whole, sized by the
  // column rather than lengthening when the key is revealed.
  test("sets the revealed key beside the agreement", async ({ page }) => {
    test.setTimeout(60_000);
    const prompt = await openPrompt(page);
    await expectSideBySide(prompt);
    await expectRevealFillsFrame(page, prompt);
  });
});
