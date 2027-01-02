import { expect, type Locator } from "@playwright/test";

/** Shows a tab of System Monitor, opening it from the desktop's menu. */
export async function showSystemMonitorTab(
  pane: Locator,
  tabName: "Environment" | "Logs" | "Status",
): Promise<void> {
  if ((await pane.getByRole("tab", { name: "Logs" }).count()) === 0) {
    await pane.getByRole("button", { name: "Menu", exact: true }).click();
    await pane
      .page()
      .locator(".menu")
      .getByRole("button", { name: "System Monitor" })
      .click();
  }

  const tab = pane.getByRole("tab", { name: tabName });
  await expect(tab).toBeVisible();
  if ((await tab.getAttribute("aria-selected")) !== "true") {
    await tab.click();
  }
}
