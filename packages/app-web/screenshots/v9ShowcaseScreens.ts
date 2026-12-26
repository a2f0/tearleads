import { expect, type Locator, type Page } from "@playwright/test";
import { openWindowedApp, visiblePane, waitForBooted } from "./appShell";
import {
  contactContainerFolder,
  type FolderExpectation,
  seedExpectations,
} from "./continuity";
import { scrollToExplorerRow } from "./documentImages";
import {
  assertAtLeastImagesDecoded,
  assertImagesDecoded,
} from "./imageReadiness";

/*
 * Schema-v9 showcase captures: Favorites (populated via Explorer's real
 * Add to Favorites action), Search + Include Trash, Shared with Me (showing
 * personal + inbound peer organizations), OrgSwitcher (showing the renamed
 * household workspace and New organization action), Explorer Grid view,
 * ContactContainerView (`Family/Health/Mom`), and the owner's populated
 * self-contact (`Maya Reyes`).
 */

type Scope = Page | Locator;

const EXPLORER_ITEM_VIEW_STORAGE_KEY = "tearleads.explorer:item-view";

function pageOf(scope: Scope): Page {
  return "page" in scope ? scope.page() : scope;
}

/** Finds folder paths whose notes or files include a favorite title. */
function collectNestedFavoriteGroups(
  folders: readonly FolderExpectation[],
  favoriteDocTitles: ReadonlySet<string>,
  parentPath: readonly string[] = [],
): Array<{ readonly path: readonly string[]; readonly titles: string[] }> {
  const out: Array<{
    readonly path: readonly string[];
    readonly titles: string[];
  }> = [];
  for (const folder of folders) {
    const path = [...parentPath, folder.name];
    const titles = [
      ...folder.notes
        .map(({ title }) => title)
        .filter((title) => favoriteDocTitles.has(title)),
      ...(folder.files ?? [])
        .map(({ title }) => title)
        .filter((title) => favoriteDocTitles.has(title)),
    ];
    if (titles.length > 0) {
      out.push({ path, titles });
    }
    out.push(
      ...collectNestedFavoriteGroups(
        folder.folders ?? [],
        favoriteDocTitles,
        path,
      ),
    );
  }
  return out;
}

async function addItemToFavoritesViaMenu(
  scope: Scope,
  title: string,
): Promise<void> {
  const actions = scope.getByRole("button", {
    name: `Actions for ${title}`,
    exact: true,
  });
  await scrollToExplorerRow(scope, actions);
  await expect(actions).toHaveCount(1, { timeout: 30_000 });
  // Center the row before clicking so Playwright's click does not scroll the
  // virtual table and trigger Explorer's scroll-to-dismiss menu handler.
  await actions.evaluate((el) => {
    el.scrollIntoView({ block: "center" });
  });
  await pageOf(scope).evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(actions).toBeVisible({ timeout: 10_000 });
  await actions.click();
  const page = pageOf(scope);
  const menu = page.locator(".menu").last();
  await expect(menu).toBeVisible({ timeout: 10_000 });
  const addButton = menu.getByRole("button", {
    name: "Add to Favorites",
    exact: true,
  });
  if (await addButton.isVisible()) {
    await addButton.click();
  } else {
    await page.keyboard.press("Escape");
  }
  await expect(menu).toBeHidden({ timeout: 10_000 });
}

async function openFolderExact(
  scope: Scope,
  folderName: string,
): Promise<void> {
  const page = pageOf(scope);
  const row = scope.locator(".explorer-item-row-button").filter({
    has: page.locator(".explorer-item-name").getByText(folderName, {
      exact: true,
    }),
  });
  await scrollToExplorerRow(scope, row);
  await expect(row).toHaveCount(1, { timeout: 20_000 });
  await row.click();
}

async function openFreshExplorerScope(
  page: Page,
  routed: boolean,
): Promise<{ readonly scope: Scope; readonly close: () => Promise<void> }> {
  if (routed) {
    await page.goto("/app/explorer");
    await waitForBooted(page, "assets");
    return { close: async () => undefined, scope: page };
  }
  await openWindowedApp(page, "Explorer");
  const pane = visiblePane(page);
  const window = pane.locator(".window").first();
  await window.waitFor({ state: "visible", timeout: 20_000 });
  await window.locator(".window-maximize").click();
  await window
    .getByText("Loading...")
    .first()
    .waitFor({ state: "hidden", timeout: 10_000 });
  return {
    close: async () => {
      await window.locator(".window-close").click();
      await expect(pane.locator(".window")).toHaveCount(0);
    },
    scope: window,
  };
}

/**
 * Pins every Continuity `favorite: true` folder and document in localStorage
 * via Explorer's real "Add to Favorites" menu once before the light/dark
 * capture passes (localStorage survives theme reloads).
 */
export async function seedShowcaseFavorites(
  page: Page,
  routed: boolean,
): Promise<void> {
  const favoriteDocSet = new Set(seedExpectations.favorites.documents);
  const nestedGroups = collectNestedFavoriteGroups(
    seedExpectations.folders,
    favoriteDocSet,
  );
  const nestedDocSet = new Set(nestedGroups.flatMap((group) => group.titles));
  const rootFavoriteTitles = [
    ...seedExpectations.favorites.folders,
    ...seedExpectations.favorites.documents.filter(
      (title) => !nestedDocSet.has(title),
    ),
  ];

  const rootSession = await openFreshExplorerScope(page, routed);
  for (const title of rootFavoriteTitles) {
    await addItemToFavoritesViaMenu(rootSession.scope, title);
  }
  await rootSession.close();

  for (const group of nestedGroups) {
    const nestedSession = await openFreshExplorerScope(page, routed);
    for (const segment of group.path) {
      await openFolderExact(nestedSession.scope, segment);
    }
    for (const title of group.titles) {
      await addItemToFavoritesViaMenu(nestedSession.scope, title);
    }
    await nestedSession.close();
  }
}

export async function assertFavoritesCaptureReady(scope: Scope): Promise<void> {
  const totalExpected =
    seedExpectations.favorites.folders.length +
    seedExpectations.favorites.documents.length;
  await expect(
    scope.getByText(`${totalExpected} items`, { exact: true }),
  ).toBeVisible({ timeout: 30_000 });
  const firstFolder = seedExpectations.favorites.folders[0];
  if (firstFolder) {
    await expect(
      scope.getByText(firstFolder, { exact: true }).first(),
    ).toBeVisible({ timeout: 30_000 });
  }
  const firstDoc = seedExpectations.favorites.documents[0];
  if (firstDoc) {
    await expect(
      scope.getByText(firstDoc, { exact: true }).first(),
    ).toBeVisible({ timeout: 30_000 });
  }
}

export async function assertSearchCaptureReady(scope: Scope): Promise<void> {
  const input = scope.getByLabel("Search documents", { exact: true });
  await expect(input).toBeVisible({ timeout: 30_000 });
  await input.fill("Cascadia");
  await expect(
    scope.getByText("Cascadia Sound Health Insurance", { exact: true }).first(),
  ).toBeVisible({ timeout: 60_000 });
  await expect(
    scope.getByText("Cascadia Fishing License", { exact: true }).first(),
  ).toBeVisible({ timeout: 60_000 });
}

export async function assertSharedWithMeCaptureReady(
  scope: Scope,
): Promise<void> {
  const table = scope.getByRole("table", {
    name: "Shared with Me",
    exact: true,
  });
  await expect(table).toBeVisible({ timeout: 60_000 });
  await expect(table).toContainText(seedExpectations.organizationName, {
    timeout: 60_000,
  });
  for (const share of seedExpectations.externalShares) {
    await expect(table).toContainText(share.organizationName, {
      timeout: 60_000,
    });
    for (const folder of share.folders) {
      await expect(table).toContainText(folder.name, { timeout: 60_000 });
    }
  }
}

async function openSearchTrashDetail(scope: Scope): Promise<void> {
  const input = scope.getByLabel("Search documents", { exact: true });
  await expect(input).toBeVisible({ timeout: 30_000 });
  const includeTrash = scope.getByLabel("Include Trash", { exact: true });
  if (!(await includeTrash.isVisible())) {
    await scope
      .getByRole("button", { name: "Search filters", exact: true })
      .click();
    await expect(includeTrash).toBeVisible({ timeout: 10_000 });
  }
  await includeTrash.check();
  await input.fill("Old");
  for (const title of [
    ...seedExpectations.trash.notes,
    ...seedExpectations.trash.files.map(({ title: fileTitle }) => fileTitle),
  ]) {
    await expect(scope.getByText(title, { exact: true }).first()).toBeVisible({
      timeout: 60_000,
    });
  }
}

async function openOrgSwitcherDetail(scope: Scope): Promise<void> {
  const trigger = scope.getByRole("combobox", {
    name: "Organizations",
    exact: true,
  });
  await expect(trigger).toBeVisible({ timeout: 30_000 });
  await expect(trigger).toContainText(seedExpectations.organizationName, {
    timeout: 60_000,
  });
  await trigger.click();
  const page = pageOf(scope);
  const listbox = page.locator(".mini-app-select-menu-popover").last();
  await expect(listbox).toBeVisible({ timeout: 15_000 });
  await expect(listbox).toContainText(seedExpectations.organizationName, {
    timeout: 30_000,
  });
  await expect(listbox).toContainText("New Organization", {
    timeout: 30_000,
  });
}

async function openExplorerGridDetail(scope: Scope): Promise<void> {
  const page = pageOf(scope);
  const gridFrame = scope.locator('[data-item-view="grid"]');
  for (let step = 0; step < 3 && !(await gridFrame.isVisible()); step += 1) {
    const toggle = page
      .getByRole("button", {
        name: /^Switch to (large rows|grid|small rows)$/u,
      })
      .first();
    await expect(toggle).toBeVisible({ timeout: 20_000 });
    await toggle.click();
  }
  await expect(gridFrame).toBeVisible({ timeout: 20_000 });
  await expect(
    gridFrame.getByText("Family", { exact: true }).first(),
  ).toBeVisible({ timeout: 30_000 });
  await expect(
    gridFrame.getByText("2021 Vespera Ridgeway", { exact: true }).first(),
  ).toBeVisible({ timeout: 30_000 });
  await assertAtLeastImagesDecoded(gridFrame.locator("img"), 1);
}

async function resetExplorerItemView(page: Page): Promise<void> {
  await page.evaluate((key) => {
    localStorage.removeItem(key);
  }, EXPLORER_ITEM_VIEW_STORAGE_KEY);
}

async function openContactContainerMomDetail(scope: Scope): Promise<void> {
  for (const segment of contactContainerFolder.path) {
    await openFolderExact(scope, segment);
  }
  const contactViewButton = scope.getByRole("button", {
    name: "Contact view",
    exact: true,
  });
  await expect(contactViewButton).toHaveAttribute("aria-pressed", "true", {
    timeout: 30_000,
  });
  await expect(
    scope.getByRole("heading", { name: "Mom", exact: true }).first(),
  ).toBeVisible({ timeout: 30_000 });
  await expect(
    scope
      .locator(".contact-document-fields")
      .getByText("Rosa", { exact: true })
      .first(),
  ).toBeVisible({ timeout: 30_000 });
  await assertImagesDecoded(
    scope.getByRole("img", { name: "Avatar for Mom", exact: true }),
    1,
  );
  await expect(
    scope
      .getByRole("region", { name: "Medications", exact: true })
      .getByText("Lisinopril 10 mg", { exact: true }),
  ).toBeVisible({ timeout: 30_000 });
  const firstNote = contactContainerFolder.folder.notes[0];
  if (firstNote) {
    await expect(
      scope
        .getByRole("region", { name: "Container notes", exact: true })
        .getByRole("button", {
          name: `Open ${firstNote.title}`,
          exact: true,
        }),
    ).toBeVisible({ timeout: 30_000 });
  }
}

async function openOwnerContactDetail(scope: Scope): Promise<void> {
  const ownerName = seedExpectations.owner.displayName;
  await expect(scope.locator(".mini-app-row--button").first()).toBeVisible({
    timeout: 30_000,
  });
  const row = scope
    .locator(".mini-app-row--button", { hasText: ownerName })
    .first();
  if ((await row.count()) === 0) {
    const frame = scope.locator(".mini-app-virtual-list-frame").first();
    for (let step = 0; step < 30 && (await row.count()) === 0; step += 1) {
      if ((await frame.count()) === 0) break;
      const moved = await frame.evaluate((el) => {
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        if (el.scrollTop >= maxTop) return false;
        const delta = Math.max(120, Math.floor(el.clientHeight * 0.7));
        el.scrollTop = Math.min(maxTop, el.scrollTop + delta);
        return true;
      });
      if (!moved) break;
      await pageOf(scope).evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve()),
          ),
      );
    }
  }
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.click();
  await expect(
    scope.getByRole("heading", { name: ownerName, exact: true }),
  ).toBeVisible({ timeout: 20_000 });
  await assertImagesDecoded(
    scope.getByRole("img", { name: `Avatar for ${ownerName}`, exact: true }),
    1,
  );
}

export const V9_SHOWCASE_SCREENS = [
  {
    name: "search-trash",
    route: "/app/search",
    menuLabel: "Search",
    open: openSearchTrashDetail,
  },
  {
    name: "org-switcher",
    route: "/app/org-manager",
    menuLabel: "Org Manager",
    open: openOrgSwitcherDetail,
  },
  {
    name: "explorer-grid",
    route: "/app/explorer",
    menuLabel: "Explorer",
    open: openExplorerGridDetail,
    afterCapture: resetExplorerItemView,
  },
  {
    name: "contact-container-mom",
    route: "/app/explorer",
    menuLabel: "Explorer",
    open: openContactContainerMomDetail,
  },
  {
    name: "owner-contact-detail",
    route: "/app/contacts",
    menuLabel: "Contacts",
    open: openOwnerContactDetail,
  },
] as const;
