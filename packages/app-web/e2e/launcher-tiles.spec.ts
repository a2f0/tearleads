import { expect, test } from "./appTest";

for (const { name, width, height, moveToBottom } of [
  { name: "narrow phone", width: 320, height: 700, moveToBottom: false },
  { name: "phone", width: 360, height: 800, moveToBottom: false },
  { name: "wide phone", width: 600, height: 800, moveToBottom: false },
  { name: "tablet", width: 800, height: 1000, moveToBottom: true },
  { name: "desktop", width: 1440, height: 900, moveToBottom: true },
  { name: "wide desktop", width: 2560, height: 1200, moveToBottom: true },
]) {
  test(`${name} bottom launcher icons scale with their tiles`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.goto("/app/explorer");

    if (moveToBottom) {
      await page
        .locator(".routed-pane-rail")
        .getByRole("button", { name: "Move launcher to bottom" })
        .click();
    }
    await page.getByRole("button", { name: "Menu", exact: true }).click();

    const tile = page.locator(".routed-pane-sheet-tile").first();
    await expect(tile).toBeVisible({ timeout: 30_000 });
    const tileBox = await tile.boundingBox();
    const iconBox = await tile.locator("svg").boundingBox();
    if (!tileBox || !iconBox) {
      throw new Error("Expected a launcher tile and icon.");
    }

    expect(iconBox.width).toBeGreaterThanOrEqual(48);
    expect(iconBox.width).toBeLessThanOrEqual(80);
    expect(iconBox.width / tileBox.width).toBeGreaterThanOrEqual(0.28);
    expect(iconBox.width / tileBox.width).toBeLessThanOrEqual(0.45);
    expect(iconBox.height).toBeCloseTo(iconBox.width, 0);
  });
}

test("tablet bottom launcher fits its tiles without scrolling", async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 1000 });
  await page.goto("/app/explorer");
  await page
    .locator(".routed-pane-rail")
    .getByRole("button", { name: "Move launcher to bottom" })
    .click();
  await page.getByRole("button", { name: "Menu", exact: true }).click();

  const sheet = page.locator(".routed-pane-sheet");
  await expect(sheet).toHaveAttribute("data-open", "true");
  const { clientHeight, scrollHeight } = await sheet.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }));
  expect(scrollHeight).toBeLessThanOrEqual(clientHeight + 1);
});

test("phone launcher rises above a software keyboard into the room left", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  // A phone browser keeps the layout viewport when its keyboard opens and
  // shrinks only the visual viewport, which this stand-in reports.
  await page.addInitScript(() => {
    const viewport = Object.assign(new EventTarget(), {
      height: window.innerHeight,
      offsetLeft: 0,
      offsetTop: 0,
      pageLeft: 0,
      pageTop: 0,
      scale: 1,
      width: window.innerWidth,
    });
    Object.defineProperty(window, "visualViewport", { value: viewport });
    Reflect.set(window, "setTestKeyboardHeight", (height: number) => {
      viewport.height = window.innerHeight - height;
      viewport.dispatchEvent(new Event("resize"));
    });
  });
  const setKeyboardHeight = (height: number) =>
    page.evaluate((value) => {
      const setHeight: unknown = Reflect.get(window, "setTestKeyboardHeight");
      if (typeof setHeight === "function") setHeight(value);
    }, height);
  await page.goto("/app/explorer");
  await page.getByRole("button", { name: "Menu", exact: true }).click();

  const sheet = page.locator(".routed-pane-sheet");
  await expect(sheet).toHaveAttribute("data-open", "true");
  await expect(
    sheet.getByRole("searchbox", { name: "Search apps" }),
  ).toBeFocused();
  const pane = await sheet.locator("xpath=..").boundingBox();
  if (!pane) throw new Error("Expected the routed pane.");

  await setKeyboardHeight(300);
  await expect(sheet).toHaveAttribute("data-keyboard", "open");
  await expect(sheet).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)");
  const raised = await sheet.boundingBox();
  const keyboardTop = 844 - 300;
  expect((raised?.y ?? 0) + (raised?.height ?? 0)).toBeCloseTo(keyboardTop, 0);
  // It fills the room above the keyboard, short of a 16px top margin.
  expect(raised?.y).toBeCloseTo(pane.y + 16, 0);

  await setKeyboardHeight(0);
  await expect(sheet).toHaveAttribute("data-keyboard", "closed");
  const lowered = await sheet.boundingBox();
  expect((lowered?.y ?? 0) + (lowered?.height ?? 0)).toBeCloseTo(
    pane.y + pane.height,
    0,
  );

  // Closing over the keyboard, whose taskbar (and Menu button) is hidden,
  // lets go of the field so the keyboard and taskbar can come back.
  await setKeyboardHeight(300);
  const taskbar = page.locator(".routed-pane-taskbar");
  await expect(taskbar).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveAttribute("data-open", "false");
  await expect(
    sheet.getByRole("searchbox", { name: "Search apps", includeHidden: true }),
  ).not.toBeFocused();
  await expect(taskbar).toBeVisible();
});

test("iPhone SE launcher does not double keyboard spacing when layout resizes or pans", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await page.addInitScript(() => {
    const viewport = Object.assign(new EventTarget(), {
      height: window.innerHeight,
      offsetLeft: 0,
      offsetTop: 0,
      pageLeft: 0,
      pageTop: 0,
      scale: 1,
      width: window.innerWidth,
    });
    Object.defineProperty(window, "visualViewport", { value: viewport });
    Reflect.set(
      window,
      "setTestViewport",
      (height: number, offsetTop: number) => {
        viewport.height = height;
        viewport.offsetTop = offsetTop;
        viewport.pageTop = offsetTop;
        viewport.dispatchEvent(new Event("resize"));
        viewport.dispatchEvent(new Event("scroll"));
      },
    );
  });
  const setViewport = (height: number, offsetTop: number) =>
    page.evaluate(
      ([nextHeight, nextOffsetTop]) => {
        const update: unknown = Reflect.get(window, "setTestViewport");
        if (typeof update === "function") update(nextHeight, nextOffsetTop);
      },
      [height, offsetTop] as const,
    );

  await page.goto("/app/explorer");
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  const sheet = page.locator(".routed-pane-sheet");
  const search = sheet.getByRole("searchbox", { name: "Search apps" });
  await expect(sheet).toHaveAttribute("data-open", "true");
  await expect(search).toBeFocused();

  // Visual viewport shrinks for a 260px keyboard and pans down 80px.
  await setViewport(407, 80);
  await expect(sheet).toHaveAttribute("data-keyboard", "open");
  await expect(sheet).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)");
  const panned = await sheet.boundingBox();
  expect(panned?.y).toBeCloseTo(80 + 16, 0);
  expect((panned?.y ?? 0) + (panned?.height ?? 0)).toBeCloseTo(80 + 407, 0);

  // If the layout viewport shrinks while the keyboard stays open, the inset
  // must shrink with the pane rather than double-counting the keyboard height.
  await setViewport(300, 0);
  await page.setViewportSize({ width: 375, height: 500 });
  await expect(sheet).toHaveAttribute("data-keyboard", "open");
  await expect(sheet).toHaveCSS("bottom", "200px");
  const shrunkWhileOpen = await sheet.boundingBox();
  const shrunkSearch = await search.boundingBox();
  expect(
    (shrunkWhileOpen?.y ?? 0) + (shrunkWhileOpen?.height ?? 0),
  ).toBeCloseTo(300, 0);
  expect(shrunkWhileOpen?.y).toBeCloseTo(16, 0);
  expect(shrunkSearch?.y ?? -1).toBeGreaterThan(0);

  // If the layout viewport settles to the full visual viewport height (as in a
  // resizing WebView), the stale inset clears and the search field stays seen.
  await setViewport(407, 0);
  await page.setViewportSize({ width: 375, height: 407 });
  await expect(sheet).toHaveAttribute("data-keyboard", "closed");
  const resized = await sheet.boundingBox();
  const searchBox = await search.boundingBox();
  expect((resized?.y ?? 0) + (resized?.height ?? 0)).toBeCloseTo(407, 0);
  expect(resized?.y ?? -1).toBeGreaterThanOrEqual(0);
  expect(searchBox?.y ?? -1).toBeGreaterThan(0);
});
