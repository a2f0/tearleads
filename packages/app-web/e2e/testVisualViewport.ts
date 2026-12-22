import type { Page } from "@playwright/test";

/**
 * Replaces the page's visual viewport with one the test sizes, since no browser
 * under test raises a software keyboard. Install it before the page loads.
 */
export async function installTestVisualViewport(page: Page) {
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
    Reflect.set(window, "setTestViewport", (height: number, offsetTop = 0) => {
      viewport.height = height;
      viewport.offsetTop = offsetTop;
      viewport.pageTop = offsetTop;
      viewport.dispatchEvent(new Event("resize"));
      if (offsetTop !== 0) {
        viewport.dispatchEvent(new Event("scroll"));
      }
    });
    Reflect.set(window, "setTestKeyboardHeight", (height: number) => {
      viewport.height = window.innerHeight - height;
      viewport.dispatchEvent(new Event("resize"));
    });
  });

  return {
    setKeyboardHeight: (height: number) =>
      page.evaluate((value) => {
        const setHeight: unknown = Reflect.get(window, "setTestKeyboardHeight");
        if (typeof setHeight === "function") setHeight(value);
      }, height),
    setViewport: (height: number, offsetTop: number) =>
      page.evaluate(
        ([nextHeight, nextOffsetTop]) => {
          const update: unknown = Reflect.get(window, "setTestViewport");
          if (typeof update === "function") update(nextHeight, nextOffsetTop);
        },
        [height, offsetTop] as const,
      ),
  };
}
