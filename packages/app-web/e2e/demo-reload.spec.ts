import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { DEMO_APP_URL } from "./demoServer";

/*
 * Regression for demo dual-pane database mounting across hard reloads:
 * Peer 1 and Peer 2 share one origin-wide LocalKeyring scope ("tearleads.sqlite"
 * and "tearleads.blob-store") and one cross-tab SQLite worker coordinator.
 *
 * Before the fix, both panes raced to create the keyring manifest on first boot
 * and Peer 2 overwrote Peer 1's manifest with a second random root key, so hard
 * reload #1 mounted Peer 2 cleanly while Peer 1 hit SQLITE_NOTADB, wiped its
 * OPFS database, and raced Contacts bootstrap into HTTP 409 conflicts.
 */

test.use({
  baseURL: DEMO_APP_URL,
  viewport: { height: 900, width: 1440 },
});

interface PaneStatus {
  readonly peerUserId: string;
  readonly publicKey: string;
  readonly sqliteWorker: string;
  readonly userId: string;
  readonly webSocket: string;
}

async function openSystemMonitor(pane: Locator): Promise<void> {
  const statusTab = pane.getByRole("tab", { name: "Status" });
  if ((await statusTab.count()) === 0) {
    await pane.getByRole("button", { name: "Menu", exact: true }).click();
    await pane
      .page()
      .locator(".menu")
      .getByRole("button", { name: "System Monitor" })
      .click();
  }
  await expect(statusTab).toBeVisible({ timeout: 30_000 });
}

async function readPaneStatus(pane: Locator): Promise<PaneStatus> {
  await openSystemMonitor(pane);
  const statusTab = pane.getByRole("tab", { name: "Status" });
  if ((await statusTab.getAttribute("aria-selected")) !== "true") {
    await statusTab.click();
  }
  const region = pane.getByRole("region", {
    exact: true,
    name: "System status",
  });
  await expect(region).toBeVisible({ timeout: 15_000 });
  const cell = async (label: string) =>
    (
      await region
        .locator("tr", {
          has: pane.page().getByRole("rowheader", { exact: true, name: label }),
        })
        .locator("td")
        .first()
        .innerText()
    ).trim();

  return {
    peerUserId: await cell("Peer User ID"),
    publicKey: await cell("Public Key"),
    sqliteWorker: await cell("SQLite Worker"),
    userId: await cell("User ID"),
    webSocket: await cell("Web Socket"),
  };
}

async function waitForPaneReady(pane: Locator): Promise<PaneStatus> {
  await openSystemMonitor(pane);
  let latest: PaneStatus = {
    peerUserId: "",
    publicKey: "",
    sqliteWorker: "",
    userId: "",
    webSocket: "",
  };
  await expect
    .poll(
      async () => {
        latest = await readPaneStatus(pane);
        return (
          latest.sqliteWorker === "ready" &&
          /^[0-9a-f]{64}$/u.test(latest.publicKey) &&
          latest.userId.length > 10 &&
          latest.peerUserId.length > 10 &&
          latest.webSocket === "connected"
        );
      },
      {
        message:
          "expected demo pane SQLite worker and peer session to be ready",
        timeout: 30_000,
      },
    )
    .toBe(true);
  return latest;
}

async function readPaneLogs(pane: Locator): Promise<string> {
  await openSystemMonitor(pane);
  const logsTab = pane.getByRole("tab", { name: "Logs" });
  if ((await logsTab.getAttribute("aria-selected")) !== "true") {
    await logsTab.click();
  }
  const panel = pane.locator(".system-monitor-tab-panel");
  await expect(panel).toBeVisible({ timeout: 15_000 });
  return panel.innerText();
}

function parsePreSchemaTableCount(logs: string): number | null {
  const match =
    /Database characteristics \(pre-schema\): (\d+) table\(s\)/u.exec(logs);
  return match?.[1] ? Number(match[1]) : null;
}

async function hardReload(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await Promise.all([
      page.waitForEvent("load", { timeout: 30_000 }),
      cdp.send("Page.reload", { ignoreCache: true }),
    ]);
  } finally {
    await cdp.detach();
  }
}

test("both demo peers mount their persisted databases intact across hard reloads", async ({
  page,
}) => {
  test.setTimeout(90_000);

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const failedApiResponses: string[] = [];

  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });
  page.on("console", (message) => {
    const text = message.text();
    if (
      text.includes("SQLITE_NOTADB") ||
      text.includes("UnreadableDatabaseRecoveryError") ||
      text.includes("file is not a database")
    ) {
      consoleErrors.push(text);
    }
  });
  page.on("response", (response) => {
    if (response.status() === 409 || response.status() >= 500) {
      failedApiResponses.push(
        `${response.status()} ${response.request().method()} ${response.url()}`,
      );
    }
  });

  await page.goto("/");
  await page
    .getByRole("checkbox", {
      name: "I agree to the Terms of Service and Privacy Policy",
    })
    .check();
  await page.getByRole("button", { name: "Continue" }).click();

  const leftPane = page.locator(".pane-left");
  const rightPane = page.locator(".pane-right");
  await expect(leftPane).toBeVisible({ timeout: 30_000 });
  await expect(rightPane).toBeVisible({ timeout: 30_000 });

  const initialLeft = await waitForPaneReady(leftPane);
  const initialRight = await waitForPaneReady(rightPane);
  expect(initialLeft.publicKey).not.toBe(initialRight.publicKey);
  expect(initialLeft.userId).toBe(initialRight.peerUserId);
  expect(initialRight.userId).toBe(initialLeft.peerUserId);

  for (const reloadRound of [1, 2]) {
    await hardReload(page);
    await expect(leftPane).toBeVisible({ timeout: 30_000 });
    await expect(rightPane).toBeVisible({ timeout: 30_000 });

    const reloadedLeft = await waitForPaneReady(leftPane);
    const reloadedRight = await waitForPaneReady(rightPane);
    expect(reloadedLeft.publicKey, `reload ${reloadRound} left key`).toBe(
      initialLeft.publicKey,
    );
    expect(reloadedLeft.userId, `reload ${reloadRound} left user`).toBe(
      initialLeft.userId,
    );
    expect(reloadedRight.publicKey, `reload ${reloadRound} right key`).toBe(
      initialRight.publicKey,
    );
    expect(reloadedRight.userId, `reload ${reloadRound} right user`).toBe(
      initialRight.userId,
    );

    for (const [label, pane] of [
      ["Peer 1", leftPane],
      ["Peer 2", rightPane],
    ] as const) {
      const logs = await readPaneLogs(pane);
      expect(
        logs,
        `reload ${reloadRound} ${label} no SQLITE_NOTADB`,
      ).not.toMatch(
        /SQLITE_NOTADB|file is not a database|wiping and recreating/u,
      );
      const tableCount = parsePreSchemaTableCount(logs);
      expect(
        tableCount,
        `reload ${reloadRound} ${label} pre-schema table count`,
      ).not.toBeNull();
      expect(
        tableCount ?? 0,
        `reload ${reloadRound} ${label} kept persisted schema tables`,
      ).toBeGreaterThanOrEqual(20);
    }
  }

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(failedApiResponses).toEqual([]);
});
