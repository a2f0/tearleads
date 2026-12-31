import { expect, test } from "../appTest";
import { SIGNED_IN_APP_URL } from "../signedInServer";

test.use({ baseURL: SIGNED_IN_APP_URL, viewport: { width: 390, height: 844 } });

/** The touch hit target and glyph, from the tokens in ui/src/styles.routed.css. */
const TOUCH_TARGET_PX = 44;
const TOUCH_ICON_PX = 24;

test("the organization section leads the menu and copies its ID from a full-size button", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.goto("/app/org-manager");
  const sections = page
    .getByRole("navigation", { name: "Org Manager sections" })
    .getByRole("button");
  await expect(sections.first()).toHaveText("Organization", {
    timeout: 60_000,
  });
  await sections.first().click();

  const copy = page.getByRole("button", {
    name: "Copy organization ID",
    exact: true,
  });
  await expect(copy).toBeVisible({ timeout: 60_000 });
  // Polled, so a measurement never lands inside the pane's entrance slide.
  await expect
    .poll(() => copy.boundingBox())
    .toMatchObject({ width: TOUCH_TARGET_PX, height: TOUCH_TARGET_PX });
  await expect
    .poll(() => copy.locator("svg").boundingBox())
    .toMatchObject({ width: TOUCH_ICON_PX, height: TOUCH_ICON_PX });
});
