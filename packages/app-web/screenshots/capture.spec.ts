import { mkdir } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  disableAnimations,
  openWindowedApp,
  preferWindowedScreenshotLayout,
  setStoredTheme,
  visiblePane,
  waitForBooted,
} from "./appShell";
import { assertCalendarCaptureReady } from "./calendarScreens";
import { seedExpectations, seedIdentity } from "./continuity";
import { DETAIL_SCREENS, openContactDetail } from "./detailScreens";
import { screenshotDeviceScreen } from "./deviceScreen";
import {
  assertOrgManagerCaptureReady,
  assertRoutedOrgManagerBaseCaptureReady,
  captureRoutedOrgManagerSections,
  ORG_MANAGER_SCREENS,
} from "./orgManagerScreens";
import {
  assertAuthenticatedOrgManager,
  signInScreenshotIdentity,
} from "./screenshotAuth";
import { importSeedIdentity } from "./seedIdentity";
import {
  assertFavoritesCaptureReady,
  assertSearchCaptureReady,
  assertSharedWithMeCaptureReady,
  seedShowcaseFavorites,
} from "./v9ShowcaseScreens";

// This file lives at packages/app-web/screenshots/, so the repo root is three
// levels up. Screenshots are written to
// `<repoRoot>/.screenshots/<project>/<theme>/` — each layout (project) is
// captured once per theme (light, dark) into its own subfolder.
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);

// The project's seed setup (seed.setup.ts) has already registered the
// Continuity identity on this project's API and synced the dataset into it
// through the `tearleads` CLI. The app self-provisions a throwaway identity on
// boot via IdentityAutopilot; we import the Continuity phrase in its place and
// sign in, and the app downloads the seeded account like any new device. Both
// layouts are captured from one spec:
//
//   mobile -> routed layout: one mini-app per URL; screenshot the viewport.
//   web    -> windowed desktop: open each mini-app as a floating window from the
//             footer launcher and screenshot the window element only.
//
// Each layout is then captured once per theme — light and dark — with the theme
// pinned via localStorage and the app reloaded between passes (see applyTheme).

// The themes to capture, in order. The light pass reproduces the historical
// (pre-dark) screenshots; the dark pass is the added set. Each is written to a
// `<project>/<theme>/` subfolder.
const THEMES = ["light", "dark"] as const;

interface RoutedScreen {
  /** URL to load; see packages/app/src/navigation/AppRoutePaths.ts. */
  route: string;
  /** Output file stem (`<name>.png`). */
  name: string;
}

// Home plus every mini-app route. `/` lands on Explorer (the routed root app).
// Keep in sync with packages/app/src/mini-apps/registry.ts.
const ROUTED_SCREENS: readonly RoutedScreen[] = [
  { route: "/", name: "home" },
  { route: "/app/explorer", name: "explorer" },
  { route: "/app/favorites", name: "favorites" },
  { route: "/app/search", name: "search" },
  { route: "/app/calendar", name: "calendar" },
  { route: "/app/contacts", name: "contacts" },
  { route: "/app/shared-with-me", name: "shared-with-me" },
  { route: "/app/org-manager", name: "org-manager" },
  { route: "/app/notes", name: "notes" },
  { route: "/app/identity-manager", name: "identity-manager" },
  { route: "/app/backup-restore", name: "backup-restore" },
  { route: "/app/system-monitor", name: "system-monitor" },
];

interface WindowedApp {
  /** Output file stem (`<name>.png`). */
  name: string;
  /** Start-menu label; see MINI_APP_MENU_ITEMS in registry.ts. */
  menuLabel: string;
}

// Windowed apps are opened from the footer Start menu.
const WINDOWED_MENU_APPS: readonly WindowedApp[] = [
  { name: "explorer", menuLabel: "Explorer" },
  { name: "favorites", menuLabel: "Favorites" },
  { name: "search", menuLabel: "Search" },
  { name: "calendar", menuLabel: "Calendar" },
  { name: "contacts", menuLabel: "Contacts" },
  { name: "shared-with-me", menuLabel: "Shared with Me" },
  { name: "org-manager", menuLabel: "Org Manager" },
  { name: "notes", menuLabel: "Notes" },
  { name: "identity-manager", menuLabel: "Identity Manager" },
  { name: "backup-restore", menuLabel: "Backup / Restore" },
  { name: "system-monitor", menuLabel: "System Monitor" },
];

// Fails loudly if signing in did not actually surface the seeded data (wrong
// identity, an unfinished download, schema drift), so we never emit blank
// screenshots that look "successful". Checks two independent read paths:
//  - Explorer lists the account's root, so the seeded driver's-license document
//    is a layout-independent signal the documents downloaded.
//  - Contacts reads the identity-scoped Contacts system container, so a seeded
//    contact there proves the imported identity re-derived that container's slot.
const SEEDED_CONTACT_NAME = seedExpectations.contact.displayName;
// A fresh device downloads every seeded document after sign-in.
const SEEDED_DATA_TIMEOUT_MS = 60_000;

async function assertSeededDataVisible(
  page: Page,
  routed: boolean,
): Promise<void> {
  if (routed) {
    await page.goto("/app/explorer");
    await waitForBooted(page);
    await expect(
      page
        .getByText(seedExpectations.driversLicense.title, { exact: true })
        .first(),
    ).toBeVisible({
      timeout: SEEDED_DATA_TIMEOUT_MS,
    });
    await page.goto("/app/contacts");
    await waitForBooted(page);
    await expect(page.getByText(SEEDED_CONTACT_NAME).first()).toBeVisible({
      timeout: SEEDED_DATA_TIMEOUT_MS,
    });
    return;
  }

  await openWindowedApp(page, "Explorer");
  const explorerPane = visiblePane(page);
  const explorerWindow = explorerPane.locator(".window").first();
  await expect(
    explorerWindow
      .getByText(seedExpectations.driversLicense.title, { exact: true })
      .first(),
  ).toBeVisible({
    timeout: SEEDED_DATA_TIMEOUT_MS,
  });
  await explorerWindow.locator(".window-close").click();
  await expect(explorerPane.locator(".window")).toHaveCount(0);

  await openWindowedApp(page, "Contacts");
  const contactsPane = visiblePane(page);
  const contactsWindow = contactsPane.locator(".window").first();
  await expect(
    contactsWindow.getByText(SEEDED_CONTACT_NAME).first(),
  ).toBeVisible({
    timeout: SEEDED_DATA_TIMEOUT_MS,
  });
  await contactsWindow.locator(".window-close").click();
  await expect(contactsPane.locator(".window")).toHaveCount(0);
}

const SHARED_BASE_SCREEN_READY: Readonly<
  Record<string, (scope: Page | Locator) => Promise<void>>
> = {
  calendar: assertCalendarCaptureReady,
  favorites: assertFavoritesCaptureReady,
  search: assertSearchCaptureReady,
  "shared-with-me": assertSharedWithMeCaptureReady,
};

async function prepareRoutedBaseScreen(
  page: Page,
  name: string,
): Promise<void> {
  const shared = SHARED_BASE_SCREEN_READY[name];
  if (shared) {
    await shared(page);
    return;
  }
  if (name === "org-manager") {
    await assertRoutedOrgManagerBaseCaptureReady(page);
    return;
  }
  if (
    name === "contacts" &&
    !(await page.locator(".routed-pane--mobile").isVisible())
  ) {
    // Roomy layouts always select a contact; open Daniel Okafor consistently.
    await openContactDetail(page);
  }
}

async function prepareWindowedBaseScreen(
  window: Locator,
  name: string,
): Promise<void> {
  const shared = SHARED_BASE_SCREEN_READY[name];
  if (shared) {
    await shared(window);
    return;
  }
  if (name === "org-manager") {
    await assertOrgManagerCaptureReady(window, "directory");
  } else if (name === "contacts") {
    await openContactDetail(window);
  }
}

async function captureRouted(page: Page, outputDir: string): Promise<void> {
  for (const screen of ROUTED_SCREENS) {
    // The caller already navigated + booted for the assertion, so skip the
    // redundant reload for whichever route we are already on. Normalize trailing
    // slashes so a router redirect (e.g. "/app/explorer/") is not treated as a
    // different route and re-navigated needlessly.
    const currentPath = new URL(page.url()).pathname.replace(/\/$/, "") || "/";
    const targetPath = screen.route.replace(/\/$/, "") || "/";
    if (currentPath !== targetPath) {
      await page.goto(screen.route);
      await waitForBooted(page, "assets");
    }
    await disableAnimations(page);
    await prepareRoutedBaseScreen(page, screen.name);
    await screenshotDeviceScreen(
      page,
      path.join(outputDir, `${screen.name}.png`),
    );
  }
}

// Screenshots the currently-open window (maximized for a large, uniform capture)
// and then closes it so the desktop is empty for the next app. When `onOpen` is
// given it runs after the window has settled and before the shot — used to click
// into a detail view.
async function captureOpenWindow(
  page: Page,
  outputDir: string,
  name: string,
  onOpen?: (window: Locator) => Promise<void>,
): Promise<void> {
  const pane = visiblePane(page);
  const window = pane.locator(".window").first();
  await window.waitFor({ state: "visible", timeout: 20_000 });
  // Disable animations before maximizing so the transition is instant and the
  // window is already at its final size before we wait on content.
  await disableAnimations(page);
  await window.locator(".window-maximize").click();
  // Let the freshly-mounted app's data queries resolve so content is not
  // captured mid-"Loading…". Resolves immediately if absent.
  await window
    .getByText("Loading...")
    .first()
    .waitFor({ state: "hidden", timeout: 10_000 });
  if (onOpen) {
    await onOpen(window);
  }
  await window.screenshot({ path: path.join(outputDir, `${name}.png`) });
  await window.locator(".window-close").click();
  await expect(pane.locator(".window")).toHaveCount(0);
}

async function captureWindowed(page: Page, outputDir: string): Promise<void> {
  for (const app of WINDOWED_MENU_APPS) {
    await openWindowedApp(page, app.menuLabel);
    await captureOpenWindow(page, outputDir, app.name, (window) =>
      prepareWindowedBaseScreen(window, app.name),
    );
  }
}

async function captureWindowedOrgManagerSections(
  page: Page,
  outputDir: string,
): Promise<void> {
  for (const screen of ORG_MANAGER_SCREENS) {
    await openWindowedApp(page, "Org Manager");
    await captureOpenWindow(page, outputDir, screen.name, async (window) => {
      await window
        .getByRole("button", { name: screen.label, exact: true })
        .click();
      await assertOrgManagerCaptureReady(window, screen.view);
    });
  }
}

// Routed: navigate to the list, click into the detail, screenshot the viewport.
async function captureRoutedDetails(
  page: Page,
  outputDir: string,
): Promise<void> {
  for (const screen of DETAIL_SCREENS) {
    await page.goto(screen.route);
    await waitForBooted(page, "assets");
    // Disable animations before opening so the list->detail transition is
    // instantaneous; page.goto resets injected styles, so this must run per
    // iteration and before the interaction.
    await disableAnimations(page);
    await screen.open(page);
    await screenshotDeviceScreen(
      page,
      path.join(outputDir, `${screen.name}.png`),
    );
    if (screen.afterCapture) {
      await screen.afterCapture(page);
    }
  }
}

// Windowed: open the app window, maximize, click into the detail, screenshot the
// window, then close it so the desktop is clear for the next one.
async function captureWindowedDetails(
  page: Page,
  outputDir: string,
): Promise<void> {
  for (const screen of DETAIL_SCREENS) {
    await openWindowedApp(page, screen.menuLabel);
    await captureOpenWindow(page, outputDir, screen.name, screen.open);
    if (screen.afterCapture) {
      await screen.afterCapture(page);
    }
  }
}

// Pins the app to `theme` and reloads so it boots under that theme. The seeded
// DB persists across the reload (the per-identity DB file is untouched — only the
// theme choice key is added), so the same populated app is re-captured in the
// other theme. Hard-fails if `<html data-theme>` does not settle on the target,
// so a theme that silently failed to apply can never emit mislabeled shots.
async function applyTheme(page: Page, theme: string): Promise<void> {
  await setStoredTheme(page, theme);
  await page.reload();
  await waitForBooted(page, "assets");
  await page.waitForFunction(
    (expected) =>
      document.documentElement.getAttribute("data-theme") === expected,
    theme,
    { timeout: 20_000 },
  );
  // Re-inject after the reload (a full load resets injected styles) so the
  // capture phases start with animations already disabled.
  await disableAnimations(page);
}

test("capture screenshots", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  if (project === "web") {
    preferWindowedScreenshotLayout(page);
  }
  const projectDir = path.join(REPO_ROOT, ".screenshots", project);
  const { screenshotApiBaseUrl } = testInfo.project.metadata;
  if (typeof screenshotApiBaseUrl !== "string") {
    throw new Error(`Missing screenshot API URL for project ${project}.`);
  }

  await page.goto("/");
  await waitForBooted(page);
  // Disable animations up front so the import flow (tab switch, inputs) runs
  // instantly; later reloads reset injected styles, so it is re-applied then.
  await disableAnimations(page);
  const routed = (await page.locator(".routed-pane").count()) > 0;

  // Import the Continuity identity, whose signing key also re-derives the
  // seeded Contacts container's slot, then sign in as the account the seed
  // setup registered. The app then downloads that account's documents.
  await importSeedIdentity(page, routed, seedIdentity.identitySeedPhrase);
  await signInScreenshotIdentity(screenshotApiBaseUrl, page, routed);
  // Disable animations before asserting so a still-animating window/pane can't
  // flake the visibility check (capture phases re-inject after their navigations).
  await disableAnimations(page);
  await assertAuthenticatedOrgManager(page, routed);
  await assertSeededDataVisible(page, routed);
  await seedShowcaseFavorites(page, routed);

  // Capture a full set per theme into `<project>/<theme>/`. applyTheme reloads
  // between passes; the seeded DB survives, so each pass re-captures the same
  // populated app in the other theme.
  for (const theme of THEMES) {
    await applyTheme(page, theme);
    // A theme reload is also a fresh auth boundary. Re-establish (or confirm)
    // the session before every pass so both themes are captured from the same
    // authenticated organization state.
    await signInScreenshotIdentity(screenshotApiBaseUrl, page, routed);
    await assertAuthenticatedOrgManager(page, routed);
    const outputDir = path.join(projectDir, theme);
    await mkdir(outputDir, { recursive: true });
    if (routed) {
      await captureRouted(page, outputDir);
      await captureRoutedOrgManagerSections(page, outputDir);
      await captureRoutedDetails(page, outputDir);
    } else {
      await captureWindowed(page, outputDir);
      await captureWindowedOrgManagerSections(page, outputDir);
      await captureWindowedDetails(page, outputDir);
    }
  }
});
