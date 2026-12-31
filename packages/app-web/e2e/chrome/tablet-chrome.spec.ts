import { expect, test } from "../appTest";

/*
 * Routed-tier geometry at the tablet/iPad width, where the shell keeps its
 * persistent rail and the Explorer puts the tree and the item list on screen
 * together. Split from mobile-chrome.spec.ts, which had grown past the repo's
 * file-size budget; that file keeps the phone-width cases and this one takes
 * every test that has to run above the 760px line. Same discipline either side:
 * assert what the browser actually draws — box positions, widths, computed type
 * size — because every value here is set in CSS on top of a JSX attribute that
 * looks right on its own, so a dropped override reads as correct in the source
 * and wrong on the screen.
 */

// Four mini-apps register Refresh through useWindowRefreshMenuItem alone, which
// the windowed shell renders in its View menu. The routed shell has no menu bar
// and its nav rail only carries launcher actions, so the app bar toolbar is the
// surface that carries it. A registration that renders nowhere still
// type-checks and still passes every unit test, so assert the drawn button.
test("routed app bar carries the app's Refresh action", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 1000 });
  await page.goto("/app/explorer");

  const refresh = page
    .locator(".routed-pane-toolbar")
    .getByRole("button", { name: "Refresh" });
  await expect(refresh).toBeVisible({ timeout: 30_000 });
  await expect(refresh).toBeEnabled({ timeout: 30_000 });

  // Mid-refresh the registration re-labels itself "Refreshing..." and disables
  // the button, so an enabled "Refresh" again is the settled state.
  await refresh.click();
  await expect(refresh).toBeEnabled({ timeout: 30_000 });
});

// Explorer's own rows, which is where the routed tier's enlarged row is most
// visible: a 44px sidebar or list row leading with a 16px mark reads as a bullet
// beside the label rather than as the row's subject. Same hazard as the app
// bar's glyphs in mobile-chrome.spec.ts — the size lives in CSS over a
// `size={16}` attribute — so measure the drawn box, and measure the glyph's
// centre too, since growing it is only right if it stays on the label's centre
// line.
//
// Runs at the tablet/iPad tier rather than on a phone because that is where both
// rows are on screen at once: below 760px the sidebar is a drawer, and the
// narrow item list folds to its two-line summary, whose leading visual is a
// deliberately larger 32px square that these thresholds would not describe.
test("tablet Explorer rows draw centered touch-size glyphs", async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 1000 });
  await page.goto("/app/explorer");
  await page.getByRole("button", { name: "Show Sidebar" }).click();

  const treeRow = page
    .locator(".explorer-sidebar-row")
    .filter({ has: page.locator(".explorer-folder-icon") })
    .first();
  const itemName = page
    .locator(".explorer-item-name")
    .filter({ has: page.locator(".explorer-item-icon") })
    .first();
  await expect(treeRow).toBeVisible({ timeout: 30_000 });
  await expect(itemName).toBeVisible({ timeout: 30_000 });

  const treeRowBox = await treeRow.boundingBox();
  const treeGlyphBox = await treeRow
    .locator(".explorer-folder-icon")
    .first()
    .boundingBox();
  const itemNameBox = await itemName.boundingBox();
  const itemGlyphBox = await itemName
    .locator(".explorer-item-icon")
    .first()
    .boundingBox();
  if (!treeRowBox || !treeGlyphBox || !itemNameBox || !itemGlyphBox) {
    throw new Error("Expected visible Explorer rows and their icons.");
  }

  expect(treeRowBox.height).toBeGreaterThanOrEqual(44);
  expect(treeGlyphBox.width).toBeGreaterThanOrEqual(24);
  expect(treeGlyphBox.height).toBeGreaterThanOrEqual(24);
  expect(itemGlyphBox.width).toBeGreaterThanOrEqual(24);
  expect(itemGlyphBox.height).toBeGreaterThanOrEqual(24);

  // The tree glyph centres on its whole row; the list glyph centres on the name
  // control it leads, whose row can be taller when a neighbouring cell wraps.
  const centerY = (box: { y: number; height: number }) =>
    box.y + box.height / 2;
  expect(centerY(treeGlyphBox)).toBeCloseTo(centerY(treeRowBox), 0);
  expect(centerY(itemGlyphBox)).toBeCloseTo(centerY(itemNameBox), 0);
});

// The folder you are inside has no row of its own, so its overflow menu hangs
// off the container header — one kebab directly above a column of identical
// ones, placed by two rules that never mention each other: the header spreads
// its children to the panel's edges, the rows are inset by their actions cell's
// padding. They drifted apart by exactly that inset, which reads as a wobble
// rather than a bug. Tablet tier because that is where the 44px touch button
// made the drift the widest and the fix is scoped to it.
test("tablet container header kebab lines up with the row kebabs", async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 1000 });
  await page.goto("/app/explorer");

  const headerKebab = page.locator(
    ".explorer-detail .mini-app-header .mini-app-row-actions-button",
  );
  const rowKebab = page
    .locator(".mini-app-row-actions-cell .mini-app-row-actions-button")
    .first();
  await expect(headerKebab).toBeVisible({ timeout: 30_000 });
  await expect(rowKebab).toBeVisible({ timeout: 30_000 });

  const headerBox = await headerKebab.boundingBox();
  const rowBox = await rowKebab.boundingBox();
  if (!headerBox || !rowBox) {
    throw new Error("Expected the header and row kebabs to be laid out.");
  }

  // Same box on the same trailing edge: the two must read as one column.
  expect(headerBox.width).toBeCloseTo(rowBox.width, 0);
  expect(headerBox.x + headerBox.width).toBeCloseTo(rowBox.x + rowBox.width, 0);
});

// A picture that is plainly taller than it is wide: letterboxed against the
// wrong box it would overflow the pane on one axis, which the drawn boxes below
// measure directly.
const PICTURE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="400" viewBox="0 0 300 400">
  <rect width="300" height="400" fill="#f5c518"/>
  <rect x="10" y="10" width="280" height="380" fill="none" stroke="#0d6b32" stroke-width="20"/>
</svg>`;

// An image attachment opens in the shared image viewer. On a phone that is the
// whole viewport — the viewer exists so a picture can be pinched and panned
// where nothing else fits — but this tier keeps a rail, an app bar, a tree, and
// a taskbar on screen beside the content, and covering them read as a different
// app having taken over rather than a preview inside this one. It fills the
// content pane here instead, like the note attachment preview beside it.
//
// The fill is pure CSS (`sticky` keyed to the pane) over a portal target, so a
// dropped override would still carry every class and only the browser's layout
// would show it. Assert the drawn boxes.
const TABLET_VIEWPORT = { height: 1000, width: 900 } as const;

test("desktop tablet launcher can open from the bottom", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");

  const pane = page.locator(".routed-pane--tablet");
  await expect(pane).toBeVisible();
  await expect(pane).toHaveAttribute("data-sidebar", "closed");
  await expect(pane).toHaveAttribute("data-launcher-placement", "side");
  const rail = pane.locator(".routed-pane-rail");
  const moveToBottom = rail.getByRole("button", {
    name: "Move launcher to bottom",
  });
  const toggleBox = await rail
    .getByRole("button", { name: "Expand navigation rail" })
    .boundingBox();
  const placementBox = await moveToBottom.boundingBox();
  if (!toggleBox || !placementBox) {
    throw new Error("Expected both launcher rail controls.");
  }
  expect(placementBox.y).toBeGreaterThan(toggleBox.y + toggleBox.height);
  await moveToBottom.click();
  await expect(pane).toHaveAttribute("data-launcher-placement", "bottom");
  await expect(rail).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Menu", exact: true }),
  ).toBeFocused();

  await pane.evaluate((element) => {
    (element as HTMLElement).style.setProperty("--safe-area-left", "24px");
  });
  await page.getByRole("button", { name: "Show Sidebar" }).click();
  await expect(page.locator(".routed-pane-sidebar")).toHaveCSS(
    "padding-left",
    "24px",
  );
  await page.getByRole("button", { name: "Hide Sidebar" }).click();
  await expect(pane.locator(".routed-pane-main")).toHaveCSS(
    "padding-left",
    "24px",
  );

  await page.getByRole("button", { name: "Menu", exact: true }).click();
  const sheet = page.locator(".routed-pane-sheet");
  await expect(sheet).toHaveAttribute("data-open", "true");
  await expect(sheet).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)");
  const box = await sheet.boundingBox();
  expect(box).not.toBeNull();
  expect(box?.y).toBeGreaterThan(300);
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeCloseTo(900, 0);

  await sheet.getByRole("link", { name: "Settings" }).click();
  await expect(pane).toHaveAttribute("data-launcher-placement", "bottom");
  await expect(page.locator(".routed-pane-sheet")).toHaveAttribute(
    "data-open",
    "false",
  );
  await page.reload();
  await expect(pane).toHaveAttribute("data-launcher-placement", "bottom");
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await sheet.getByRole("button", { name: "Move launcher to side" }).click();
  await expect(pane).toHaveAttribute("data-launcher-placement", "side");
  await expect(rail).toBeVisible();
  await expect(rail).toHaveAttribute("data-state", "open");
  await expect(
    page.getByRole("button", { name: "Menu", exact: true }),
  ).toBeFocused();
});

// In tablet side mode the taskbar's centered Menu button opens the rail, and
// the open rail is the only open-state signal. A fill kept on the button while
// the rail was open read as a focus ring around the logo after every click.
// Both the windowing shell (the fill) and the app (the logo's inverted tones)
// style the button, so read the drawn background and the resolved logo tone.
test("tablet Menu button stays unfilled while the rail is open", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");

  const pane = page.locator(".routed-pane--tablet");
  await expect(pane).toHaveAttribute("data-launcher-placement", "side");
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  const logoTone = () =>
    menu.evaluate((element) =>
      getComputedStyle(element).getPropertyValue("--tearleads-logo-secondary"),
    );
  const restingTone = await logoTone();

  await menu.click();
  await expect(pane.locator(".routed-pane-rail")).toHaveAttribute(
    "data-state",
    "open",
  );
  await expect(menu).toBeFocused();
  // Hover fills the button too; take the pointer off it before reading.
  await page.mouse.move(0, 450);
  await expect(menu).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  expect(await logoTone()).toBe(restingTone);
});

test("routed internal sidebar has its own surface color", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/app/explorer");
  await page.getByRole("button", { name: "Show Sidebar" }).click();

  const pane = page.locator(".routed-pane--tablet");
  await expect(pane.locator(".routed-pane-sidebar")).toBeVisible({
    timeout: 30_000,
  });
  const surfaces = await pane.evaluate((element) => {
    const color = (selector: string) => {
      const surface = element.querySelector(selector);
      if (!surface) throw new Error(`Missing ${selector}`);
      return getComputedStyle(surface).backgroundColor;
    };
    return [
      color(".routed-pane-rail"),
      color(".routed-pane-sidebar"),
      getComputedStyle(element).backgroundColor,
    ];
  });
  expect(new Set(surfaces).size).toBe(3);
  expect(surfaces[1]).not.toBe("rgba(0, 0, 0, 0)");
});

test("tablet image viewer fills the content pane, not the screen", async ({
  page,
}) => {
  await page.setViewportSize(TABLET_VIEWPORT);
  await page.goto("/app/notes");
  await page
    .getByRole("button", { name: "New Note", exact: true })
    .click({ timeout: 30_000 });
  await page.getByRole("textbox", { name: "Notes editor" }).waitFor();
  await page.locator(".note-document-file-input").setInputFiles({
    buffer: Buffer.from(PICTURE_SVG),
    mimeType: "image/svg+xml",
    name: "picture.svg",
  });
  // The attachment round-trips through storage before its tile appears, so wait
  // it out on the suite's budget rather than the click's default.
  const openPicture = page.getByRole("button", { name: "Open picture.svg" });
  await expect(openPicture).toBeVisible({ timeout: 30_000 });
  await openPicture.click();

  const viewer = page.locator(".mini-app-image-viewer");
  await expect(viewer).toBeVisible({ timeout: 30_000 });

  const paneBox = await page.locator(".routed-pane-main").boundingBox();
  const railBox = await page.locator(".routed-pane-rail").boundingBox();
  const viewerBox = await viewer.boundingBox();
  if (!paneBox || !railBox || !viewerBox) {
    throw new Error("Expected the shell and the image viewer to be laid out.");
  }

  expect(viewerBox.x).toBeCloseTo(paneBox.x, 0);
  expect(viewerBox.y).toBeCloseTo(paneBox.y, 0);
  expect(viewerBox.width).toBeCloseTo(paneBox.width, 0);
  expect(viewerBox.height).toBeCloseTo(paneBox.height, 0);
  // Stated from the other side too: the nav rail is beside the viewer, not under
  // it, and the viewer stops short of the viewport it used to cover.
  expect(viewerBox.x).toBeGreaterThanOrEqual(railBox.x + railBox.width);
  expect(viewerBox.width).toBeLessThan(TABLET_VIEWPORT.width);

  // The picture itself is drawn inside that box, not letterboxed against the
  // viewport it no longer covers.
  const imageBox = await viewer.locator("img").boundingBox();
  if (!imageBox) {
    throw new Error("Expected the viewer image to be laid out.");
  }
  expect(imageBox.height).toBeLessThanOrEqual(viewerBox.height + 1);
  expect(imageBox.width).toBeLessThanOrEqual(viewerBox.width + 1);
  expect(imageBox.height).toBeGreaterThan(100);

  // It is still the viewer, and it still closes from inside the pane.
  await expect(viewer.getByRole("button", { name: "Zoom in" })).toBeVisible();
  await viewer.getByRole("button", { name: "Close", exact: true }).click();
  await expect(viewer).toHaveCount(0);
});
