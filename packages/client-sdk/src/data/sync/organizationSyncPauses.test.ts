import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { createDomainScope } from "../shared/domainScope";
import {
  getOrCreateOrganizationSyncPauses,
  loadOrganizationSyncPausesBeforeSync,
} from "./organizationSyncPauses";

const METADATA_SLOT = `sys_v1_${"m".repeat(43)}`;

test("a replaced pause set persists for a later scope on the same database", async () => {
  const { close, execSql } = await createTestExecSql(
    "organization-sync-pauses",
  );
  try {
    const first = getOrCreateOrganizationSyncPauses(createDomainScope());
    expect(await first.replace(execSql, ["org-b", "org-a"])).toEqual({
      paused: ["org-a", "org-b"],
      resumed: [],
    });
    expect(await first.replace(execSql, ["org-b", "org-c"])).toEqual({
      paused: ["org-c"],
      resumed: ["org-a"],
    });
    expect(await first.replace(execSql, ["org-c", "org-b"])).toEqual({
      paused: [],
      resumed: [],
    });

    const reopened = getOrCreateOrganizationSyncPauses(createDomainScope());
    expect(reopened.isOrganizationPaused("org-b")).toBe(false);
    await reopened.load(execSql);
    expect([...reopened.pausedOrganizationIds()].sort()).toEqual([
      "org-b",
      "org-c",
    ]);
  } finally {
    close();
  }
});

test("skips a paused organization's containers except its metadata root", async () => {
  const { close, execSql } = await createTestExecSql(
    "organization-sync-pauses-containers",
  );
  try {
    const pauses = getOrCreateOrganizationSyncPauses(createDomainScope());
    await pauses.replace(execSql, ["paused"]);
    const metadataRoot = {
      organizationId: "paused",
      parentId: null,
      systemSlot: METADATA_SLOT,
    };

    expect(pauses.isContainerPaused(metadataRoot)).toBe(false);
    expect(
      pauses.isContainerPaused({ organizationId: "paused", parentId: null }),
    ).toBe(true);
    expect(
      pauses.isContainerPaused({
        organizationId: "paused",
        parentId: "root",
        systemSlot: METADATA_SLOT,
      }),
    ).toBe(true);
    expect(
      pauses.isContainerPaused({ organizationId: "other", parentId: "root" }),
    ).toBe(false);
  } finally {
    close();
  }
});

test("notifies subscribers only when the set changes", async () => {
  const { close, execSql } = await createTestExecSql(
    "organization-sync-pauses-subscribe",
  );
  try {
    const pauses = getOrCreateOrganizationSyncPauses(createDomainScope());
    let notifications = 0;
    const unsubscribe = pauses.subscribe(() => {
      notifications += 1;
    });
    await pauses.replace(execSql, ["org-a"]);
    await pauses.replace(execSql, ["org-a"]);
    unsubscribe();
    await pauses.replace(execSql, []);

    expect(notifications).toBe(1);
  } finally {
    close();
  }
});

test("a pause set larger than SQLite binds persists whole", async () => {
  const { close, execSql } = await createTestExecSql(
    "organization-sync-pauses-bulk",
  );
  try {
    let maxBinds = 0;
    const boundedExecSql: typeof execSql = new Proxy(execSql, {
      apply(target, thisArg, args) {
        const bind = args[1];
        const binds = Array.isArray(bind) ? bind.length : 0;
        maxBinds = Math.max(maxBinds, binds);
        if (binds > 999)
          throw new Error(`SQLite bind limit exceeded: ${binds}`);
        return Reflect.apply(target, thisArg, args);
      },
    });
    const organizationIds = Array.from(
      { length: 1_001 },
      (_, index) => `org-${String(index).padStart(4, "0")}`,
    );

    await getOrCreateOrganizationSyncPauses(createDomainScope()).replace(
      boundedExecSql,
      organizationIds,
    );

    const reopened = getOrCreateOrganizationSyncPauses(createDomainScope());
    await reopened.load(execSql);
    expect(reopened.pausedOrganizationIds().size).toBe(organizationIds.length);
    expect(maxBinds).toBeLessThanOrEqual(999);
  } finally {
    close();
  }
});

test("a failed pause read lets a store start and holds every organization until a read succeeds", async () => {
  const domainScope = createDomainScope();
  const pauses = getOrCreateOrganizationSyncPauses(domainScope);
  const logs: string[] = [];
  expect(pauses.holdsSync("org-a")).toBe(false);

  await loadOrganizationSyncPausesBeforeSync({
    domainScope,
    execSql: async () => {
      throw new Error("database unavailable");
    },
    log: (message) => logs.push(message),
  });

  expect(logs).toEqual(["Sync: could not read the organization sync pauses"]);
  // Which organizations are paused is unknown, so none may sync.
  expect(pauses.holdsSync("org-a")).toBe(true);
  expect(pauses.isOrganizationPaused("org-a")).toBe(false);

  const { close, execSql } = await createTestExecSql(
    "organization-sync-pauses-retry",
  );
  try {
    await pauses.load(execSql);
    expect(pauses.holdsSync("org-a")).toBe(false);
    await pauses.replace(execSql, ["org-a"]);
    expect(pauses.holdsSync("org-a")).toBe(true);
    expect(pauses.holdsSync("org-b")).toBe(false);
  } finally {
    close();
  }
});

test("clearResumeResets leaves SQLite and memory unchanged when stillCurrent returns false", async () => {
  const { close, execSql } = await createTestExecSql(
    "organization-sync-pauses-stale-clear",
  );
  try {
    const pauses = getOrCreateOrganizationSyncPauses(createDomainScope());
    await pauses.replace(execSql, ["org-stale"]);
    await pauses.replace(execSql, []);
    const snapshot = new Map(pauses.pendingResumeResets());
    expect(snapshot.size).toBe(1);

    const committed = await pauses.clearResumeResets(execSql, snapshot, {
      stillCurrent: () => false,
    });
    expect(committed).toBe(false);
    expect(pauses.pendingResumeResets().get("org-stale")).toBe(
      snapshot.get("org-stale"),
    );

    const reopened = getOrCreateOrganizationSyncPauses(createDomainScope());
    await reopened.load(execSql);
    expect(reopened.pendingResumeResets().get("org-stale")).toBe(
      snapshot.get("org-stale"),
    );
  } finally {
    close();
  }
});
