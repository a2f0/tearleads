import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserContext, webkit } from "@playwright/test";

/** A browser context whose pages can use OPFS `SyncAccessHandle`s. */
export async function openOpfsContext(
  browserName: string,
  defaultContext: BrowserContext,
  baseURL: string | undefined,
): Promise<{
  readonly context: BrowserContext;
  readonly cleanup: () => Promise<void>;
}> {
  if (browserName !== "webkit") {
    return { cleanup: async () => {}, context: defaultContext };
  }
  // Playwright's default WebKit context uses a non-persistent data store
  // (Private Browsing), where WebKit rejects navigator.storage.getDirectory().
  // Launch a temporary persistent profile (Playwright's runner still hooks it
  // for trace: "retain-on-failure") so WebKit enables OPFS SyncAccessHandle.
  const userDataDir = await mkdtemp(join(tmpdir(), "tearleads-webkit-opfs-"));
  try {
    const persistent = await webkit.launchPersistentContext(userDataDir, {
      ...(baseURL !== undefined ? { baseURL } : {}),
    });
    return {
      cleanup: async () => {
        try {
          await persistent.close();
        } finally {
          await rm(userDataDir, { force: true, recursive: true });
        }
      },
      context: persistent,
    };
  } catch (error) {
    await rm(userDataDir, { force: true, recursive: true });
    throw error;
  }
}
