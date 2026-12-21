import { describe, expect, spyOn, test } from "bun:test";
import { DATABASE_TRANSACTION_BUSY_MESSAGE } from "@tearleads/sqlite-worker/types";
import {
  createRootEngine,
  follow,
  OWN_ROOT,
  settle,
  signedInTab,
} from "./engineSessionRoot.testUtils";

async function waitForRoot(
  check: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await Bun.sleep(20);
  }
}

describe("bindEngineSessionRoot busy retries", () => {
  test("retries transient database-busy refusals until the root is read", async () => {
    const engine = createRootEngine();
    engine.verified.set("org-1", OWN_ROOT);
    let busyLeft = 2;
    const arm = () =>
      engine.whileAnswering(() => {
        if (busyLeft-- <= 0) return;
        arm();
        throw new Error(DATABASE_TRANSACTION_BUSY_MESSAGE);
      });
    arm();
    const tab = signedInTab();
    const errors: unknown[] = [];
    const log = spyOn(tab, "logError").mockImplementation(
      (_message, reason) => void errors.push(reason),
    );
    const stop = follow(engine, tab);
    await waitForRoot(() => tab.session.documentContainerId === OWN_ROOT);
    stop();
    log.mockRestore();
    expect(errors).toEqual([]);
    expect(tab.session.documentContainerId).toBe(OWN_ROOT);
  });

  test("retries SQLITE_BUSY after the busy pause, and unsubscribing cancels it", async () => {
    const engine = createRootEngine();
    engine.verified.set("org-1", OWN_ROOT);
    engine.whileAnswering(() => {
      throw new Error("repo_error: SQLITE_BUSY: database is locked");
    });
    const tab = signedInTab();
    const errors: unknown[] = [];
    const log = spyOn(tab, "logError").mockImplementation(
      (_message, reason) => void errors.push(reason),
    );
    const stop = follow(engine, tab);

    const stoppedEngine = createRootEngine();
    stoppedEngine.verified.set("org-1", OWN_ROOT);
    stoppedEngine.whileAnswering(() => {
      throw new Error("repo_error: SQLITE_BUSY: database is locked");
    });
    const stoppedTab = signedInTab();
    const stopCancelled = follow(stoppedEngine, stoppedTab);
    await settle();
    expect(stoppedEngine.asked).toHaveLength(1);
    stopCancelled();

    await waitForRoot(() => tab.session.documentContainerId === OWN_ROOT);
    stop();
    log.mockRestore();
    expect(errors).toEqual([]);
    expect(tab.session.documentContainerId).toBe(OWN_ROOT);
    expect(stoppedEngine.asked).toHaveLength(1);
    expect(stoppedTab.session.documentContainerId).toBeNull();
  });

  test("does not log when the database closed underneath the read", async () => {
    const engine = createRootEngine();
    engine.whileAnswering(() => {
      throw new Error("DB has been closed.");
    });
    const tab = signedInTab();
    const errors: unknown[] = [];
    const log = spyOn(tab, "logError").mockImplementation(
      (_message, reason) => void errors.push(reason),
    );
    const stop = follow(engine, tab);
    await settle();
    stop();
    log.mockRestore();
    expect(errors).toEqual([]);
  });
});
