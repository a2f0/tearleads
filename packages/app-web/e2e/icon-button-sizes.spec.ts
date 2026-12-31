import type { Locator, Page } from "@playwright/test";
import { openWindowedApp, showExplorerSidebar } from "../screenshots/appShell";
import { expect, test } from "./appTest";
import { settleAnimations } from "./documents/searchPage";
import { openHeaderGetInfo } from "./explorer/explorerGetInfo";
import {
  openWindowedDesktop,
  switchToWindowedDesktop,
} from "./windowedDesktop";

/*
 * Every button that draws only an icon is one size: 28px around an 18px icon in
 * a window, 44px around 24px on touch (docs/ui-design-system.md, "Icon-only
 * buttons"). The size comes from CSS over a `size` attribute, and `1rem` is not
 * 16px in a window, so the source reads right while the screen is wrong. These
 * measure every such button a screen draws rather than a list of known ones, so
 * a new button is covered the day it is added.
 */
const WINDOWED = ["28x28 around 18x18", "28x28 around a character"];
const TOUCH = ["44x44 around 24x24"];

/** The app's logo is a mark in a button, not an icon. */
const NOT_AN_ICON =
  ".pane-footer-menu-button, .routed-pane-taskbar-menu-button";

interface IconButton {
  readonly label: string;
  readonly size: string;
}

async function iconButtons(page: Page): Promise<IconButton[]> {
  // A box read during an entrance slide lands off the pixel grid.
  await settleAnimations(page);
  return page.evaluate((excluded) => {
    const size = (element: Element) => {
      const { height, width } = element.getBoundingClientRect();
      return [width, height]
        .map((side) => Math.round(side * 10) / 10)
        .join("x");
    };
    return [...document.querySelectorAll("button")].flatMap((button) => {
      const icon = button.querySelector("svg");
      // The window controls draw theirs as text, such as "×". An icon's own
      // <title> is not a label the button draws.
      const label = button.cloneNode(true) as HTMLButtonElement;
      for (const svg of label.querySelectorAll("svg")) svg.remove();
      const text = label.textContent.trim();
      if (
        (icon ? text !== "" : !/^[^\p{L}\p{N}]+$/u.test(text)) ||
        !button.checkVisibility({ visibilityProperty: true }) ||
        button.matches(excluded)
      ) {
        return [];
      }
      return [
        {
          label: button.ariaLabel ?? button.title,
          size: `${size(button)} around ${icon ? size(icon) : "a character"}`,
        },
      ];
    });
  }, NOT_AN_ICON);
}

/** Checks every icon-only button on screen, once the `named` ones are drawn. */
async function expectIconButtons(
  page: Page,
  sizes: readonly string[],
  named: readonly RegExp[],
): Promise<void> {
  for (const name of named) {
    await expect(page.getByRole("button", { name }).first()).toBeVisible({
      timeout: 30_000,
    });
  }
  const drawn = await iconButtons(page);
  for (const name of named) {
    expect(
      drawn.filter((button) => name.test(button.label)),
      `an icon-only button named ${name}`,
    ).not.toEqual([]);
  }
  expect(drawn.filter((button) => !sizes.includes(button.size))).toEqual([]);
}

interface Screen {
  readonly app: string;
  /** Buttons that have to be among the measured ones. */
  readonly named: readonly RegExp[];
  readonly prepare?: (scope: Locator) => Promise<void>;
  readonly title: string;
}

const ADD_EVENT = /^Add event on /u;

const SCREENS: readonly Screen[] = [
  { app: "explorer", named: [/^Actions for /u], title: "Explorer" },
  {
    app: "calendar",
    named: [/^Previous/u, /^Next/u],
    // Days offer an add button once there is a calendar to add to.
    prepare: async (scope) => {
      const page = scope.page();
      await scope
        .getByRole("button", { name: "New Calendar", exact: true })
        .first()
        .click();
      const dialog = page.getByRole("dialog", { name: "New Calendar" });
      await dialog.getByRole("textbox").first().fill("Home");
      await dialog.getByRole("button", { name: "Create Calendar" }).click();
      await expect(
        scope.getByRole("button", { name: "New Event" }).first(),
      ).toBeVisible();
    },
    title: "Calendar",
  },
  {
    app: "search",
    named: [/^Clear/u],
    prepare: async (scope) => {
      await scope.getByRole("searchbox").first().fill("contacts");
    },
    title: "Search",
  },
  { app: "org-manager", named: [], title: "Org Manager" },
  { app: "system-monitor", named: [], title: "System Monitor" },
];

/** The sidebar once cut this button off behind a heading row wider than it. */
async function expectCalendarEditInView(page: Page): Promise<void> {
  await expect(page.getByRole("button", { name: "Edit Home" })).toBeInViewport({
    ratio: 1,
  });
}

test("windows draw every icon-only button at one size", async ({ page }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await openWindowedDesktop(page);
  const pane = page.locator(".pane:not(.pane-hidden)").first();
  for (const { app, named, prepare, title } of SCREENS) {
    await openWindowedApp(page, title);
    const window = pane.getByRole("region", { name: title, exact: true });
    await expect(window).toBeVisible();
    if (app === "explorer") await showExplorerSidebar(window);
    await prepare?.(window);
    await expectIconButtons(page, WINDOWED, [
      /^Close window$/u,
      ...named,
      ...(app === "explorer" ? [/^(Expand|Collapse) container$/u] : []),
      ...(app === "calendar" ? [ADD_EVENT] : []),
    ]);
    if (app === "calendar") await expectCalendarEditInView(page);
    await window.getByRole("button", { name: "Close window" }).click();
    await expect(window).toHaveCount(0);
  }
});

test("a window's toolbar keeps its height without buttons", async ({
  page,
}) => {
  await openWindowedDesktop(page);
  await openWindowedApp(page, "Explorer");
  const toolbar = page.locator(".window-toolbar").first();
  await expect(toolbar.getByRole("button").first()).toBeVisible();
  // With a Back button too, whose text sets the height once the font is large.
  const heights = await toolbar.evaluate((bar) => {
    const back = document.createElement("button");
    back.className = "window-toolbar-button";
    back.textContent = "Back";
    bar.prepend(back);
    return ["16px", "24px"].map((fontSize) => {
      document.documentElement.style.fontSize = fontSize;
      bar.style.fontSize = fontSize;
      const measure = (display: string) => {
        for (const child of bar.children) {
          if (child instanceof HTMLElement) child.style.display = display;
        }
        return bar.getBoundingClientRect().height;
      };
      return { empty: measure("none"), filled: measure("") };
    });
  });
  for (const { empty, filled } of heights) expect(empty).toBe(filled);
});

for (const [device, viewport] of [
  ["phone", { height: 844, width: 390 }],
  ["tablet", { height: 1000, width: 900 }],
] as const) {
  test(`a ${device} draws every icon-only button at the touch size`, async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.setViewportSize(viewport);
    const main = page.locator(".routed-pane-main");
    for (const { app, named, prepare } of SCREENS) {
      await page.goto(`/app/${app}`);
      await expect(main).toBeVisible({ timeout: 30_000 });
      await prepare?.(main);
      await expectIconButtons(page, TOUCH, named);
      if (app === "calendar") {
        // A phone's month cell is too narrow for a 44px button beside its date.
        const adds = page.getByRole("button", { name: ADD_EVENT });
        if (device === "phone") {
          await expect(adds).toHaveCount(0);
        } else {
          await expect(adds.first()).toBeVisible();
          await expectCalendarEditInView(page);
        }
      }
    }

    await page.goto("/app/explorer");
    await page.getByRole("button", { name: "Show Sidebar" }).click();
    await expectIconButtons(page, TOUCH, [/^(Expand|Collapse) container$/u]);
  });
}

/** The icon after each id that copies itself, beside the id it copies. */
async function expectCopyIcons(page: Page, side: number): Promise<void> {
  const icons = page.locator(".mini-app-copy-value svg");
  await expect(icons.first()).toBeVisible({ timeout: 30_000 });
  await settleAnimations(page);
  const sizes = await icons.evaluateAll((drawn) =>
    drawn.map((icon) => {
      const { height, width } = icon.getBoundingClientRect();
      return { height, width };
    }),
  );
  expect(sizes).toEqual(sizes.map(() => ({ height: side, width: side })));
}

test("an id's copy icon is the size of a button's icon", async ({ page }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.goto("/app/explorer");
  await page.getByRole("button", { name: "New Document" }).first().click();
  await page.getByRole("button", { name: "Blood Pressure" }).click();
  await openHeaderGetInfo(page, "document");
  await expectCopyIcons(page, 24);

  await switchToWindowedDesktop(page);
  await expectCopyIcons(page, 18);
});
