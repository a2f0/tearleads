import { type BrowserContext, expect, type Page } from "@playwright/test";

/** Runs one engine command through a page's Rust engine worker fixture. */
export function execOnFixturePage<Result>(
  page: Page,
  command: Record<string, unknown>,
): Promise<Result> {
  return page.evaluate((cmd) => {
    const api = Reflect.get(globalThis, "__tearleadsRustEngineFixture") as {
      execute(command: Record<string, unknown>): Promise<Result>;
    };
    return api.execute(cmd);
  }, command);
}

/** Deletes the database of the fixture on `page`, which must be the leader. */
export function deleteFixtureDatabase(page: Page): Promise<void> {
  return page.evaluate(() =>
    (
      Reflect.get(globalThis, "__tearleadsRustEngineFixture") as {
        deleteDatabase(): Promise<void>;
      }
    ).deleteDatabase(),
  );
}

/**
 * Opens the fixture in two tabs on one database: `tab-A`, which becomes the
 * leader and starts the worker, then `tab-B`, which follows it.
 */
export async function openLeaderAndFollower(
  context: BrowserContext,
  query: string,
): Promise<{ readonly pageA: Page; readonly pageB: Page }> {
  const pageA = await context.newPage();
  const pageB = await context.newPage();

  await pageA.goto(`/e2e/rust-engine-worker${query}&tab=tab-A`);
  await expect(pageA.locator("output")).toHaveText("Rust engine leader", {
    timeout: 15_000,
  });

  await pageB.goto(`/e2e/rust-engine-worker${query}&tab=tab-B`);
  await expect(pageB.locator("output")).toHaveText("Rust engine follower", {
    timeout: 15_000,
  });
  return { pageA, pageB };
}
