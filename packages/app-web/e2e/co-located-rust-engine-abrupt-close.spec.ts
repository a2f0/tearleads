import { expect, type Page, test } from "@playwright/test";
import { openOpfsContext } from "./opfsContext";
import {
  deleteFixtureDatabase,
  execOnFixturePage,
  openLeaderAndFollower,
} from "./rustEngineFixturePage";

interface FixtureResult {
  readonly kind?: string;
  readonly documents?: ReadonlyArray<{ readonly localId: string }>;
  readonly document?: { readonly localId: string; readonly text: string };
  readonly localIds?: ReadonlyArray<string>;
}

const CONTAINER_ID = "ctr-abrupt-1";
const SETTLED_DOCUMENTS = 6;
// Far more saves than a worker finishes in the fraction of a second before
// its page is closed (a save is about 90 storage writes and four flushes),
// and under the 500 results one search returns.
const BURST_DOCUMENTS = 450;

function execOnPage(
  page: Page,
  command: Record<string, unknown>,
): Promise<FixtureResult> {
  return execOnFixturePage<FixtureResult>(page, command);
}

function saveCommand(localId: string, text: string): Record<string, unknown> {
  return {
    method: "saveDocument",
    params: {
      containerId: CONTAINER_ID,
      documentKind: "note",
      fields: { title: `Title of ${localId}` },
      localId,
      organizationId: "org-e2e",
      text,
    },
  };
}

function burstText(index: number): string {
  return `Burst body ${index} burstmarker ${"filler ".repeat(200)}end-${index}`;
}

/**
 * Starts the burst of saves on the leader without waiting for them, so the
 * page can be closed while its worker is still writing. Returns nothing; the
 * page counts the saves the worker has acknowledged.
 */
async function startBurst(page: Page): Promise<void> {
  const commands = Array.from({ length: BURST_DOCUMENTS }, (_, index) =>
    saveCommand(`doc-burst-${index}`, burstText(index)),
  );
  await page.evaluate((cmds) => {
    const api = Reflect.get(globalThis, "__tearleadsRustEngineFixture") as {
      execute(command: Record<string, unknown>): Promise<unknown>;
    };
    let acknowledged = 0;
    Reflect.set(globalThis, "__burstAcknowledged", () => acknowledged);
    for (const cmd of cmds) {
      void api.execute(cmd).then(
        () => {
          acknowledged += 1;
        },
        () => undefined,
      );
    }
  }, commands);
}

function burstAcknowledged(page: Page): Promise<number> {
  return page.evaluate(() => {
    const read = Reflect.get(globalThis, "__burstAcknowledged") as
      | (() => number)
      | undefined;
    return read ? read() : 0;
  });
}

test("a leader tab closed while its worker is writing hands over a consistent database", {
  tag: "@cross-browser",
}, async ({ baseURL, browserName, context: defaultContext }) => {
  test.setTimeout(60_000);
  const opfs = await openOpfsContext(browserName, defaultContext, baseURL);
  try {
    const { context } = opfs;
    const suffix = crypto.randomUUID().slice(0, 8);
    const query = `?db=e2e-abrupt-${suffix}&scope=scope-abrupt-${suffix}&key=${"c".repeat(64)}&peer=peer-${suffix}`;
    const { pageA, pageB } = await openLeaderAndFollower(context, query);

    const upsert = await execOnPage(pageA, {
      method: "upsertContainer",
      params: {
        displayName: "Abrupt Folder",
        id: CONTAINER_ID,
        organizationId: "org-e2e",
      },
    });
    expect(upsert.kind).toBe("containerUpserted");
    for (let index = 0; index < SETTLED_DOCUMENTS; index += 1) {
      const saved = await execOnPage(
        pageA,
        saveCommand(`doc-settled-${index}`, `Settled body ${index}`),
      );
      expect(saved.kind).toBe("documentSaved");
    }

    // Close the leader's page while its worker is part-way through the
    // burst. The page never asks the worker to close its database: the
    // browser ends the worker wherever it is.
    await startBurst(pageA);
    let acknowledged = 0;
    await expect
      .poll(
        async () => {
          acknowledged = await burstAcknowledged(pageA);
          return acknowledged;
        },
        { timeout: 15_000 },
      )
      .toBeGreaterThanOrEqual(3);
    await pageA.close();

    await expect(pageB.locator("output")).toHaveText("Rust engine leader", {
      timeout: 15_000,
    });

    // Every save the old worker acknowledged is there, and each document
    // that is there is whole: its list row, its text, and its search entry.
    const listed = await execOnPage(pageB, {
      containerId: CONTAINER_ID,
      method: "listDocuments",
    });
    const ids = (listed.documents ?? []).map((doc) => doc.localId).sort();
    const settled = ids.filter((id) => id.startsWith("doc-settled-"));
    const burst = ids.filter((id) => id.startsWith("doc-burst-"));
    expect(settled).toHaveLength(SETTLED_DOCUMENTS);
    expect(burst.length).toBeGreaterThanOrEqual(acknowledged);
    // The worker was ended before it finished, so this is a handover from a
    // worker that never closed its database.
    expect(burst.length).toBeLessThan(BURST_DOCUMENTS);
    expect(settled.length + burst.length).toBe(ids.length);
    for (const localId of burst) {
      const index = Number(localId.slice("doc-burst-".length));
      const read = await execOnPage(pageB, { localId, method: "readDocument" });
      expect(read.document?.text).toBe(burstText(index));
    }
    const found = await execOnPage(pageB, {
      limit: BURST_DOCUMENTS,
      method: "searchDocuments",
      query: "burstmarker",
    });
    expect([...(found.localIds ?? [])].sort()).toEqual(burst);

    // The new leader's worker writes to the database it took over.
    const after = await execOnPage(
      pageB,
      saveCommand("doc-after-handover", "Saved by the next leader"),
    );
    expect(after.kind).toBe("documentSaved");
    const reread = await execOnPage(pageB, {
      localId: "doc-after-handover",
      method: "readDocument",
    });
    expect(reread.document?.text).toBe("Saved by the next leader");

    await deleteFixtureDatabase(pageB);
  } finally {
    await opfs.cleanup();
  }
});
