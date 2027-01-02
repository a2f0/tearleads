import { expect, jest, test } from "bun:test";
import { DATABASE_BUSY_RUN_LIMIT } from "@tearleads/client-sdk/sqlite";
import { KeyingVerificationError } from "@tearleads/crypto";
import { DATABASE_TRANSACTION_BUSY_MESSAGE } from "@tearleads/sqlite-worker/types";
import {
  directoryAndGroups,
  fakeRosterSeedActions,
  members,
} from "../stores/org-manager/rosterSeed.testUtils";
import {
  attemptPeerRosterSeed,
  shouldAttemptRosterSeed,
} from "./demoPeerRosterSeed";
import { demoAttemptsAfterFailure } from "./demoPeerSeedLoop";

test("shouldAttemptRosterSeed requires write access, auth, personal org, and a peer id", () => {
  expect(
    shouldAttemptRosterSeed({
      canWrite: true,
      isAuthenticated: true,
      isPersonalOrganization: true,
      peerUserId: "peer",
    }),
  ).toBe(true);
  expect(
    shouldAttemptRosterSeed({
      canWrite: false,
      isAuthenticated: true,
      isPersonalOrganization: true,
      peerUserId: "peer",
    }),
  ).toBe(false);
  expect(
    shouldAttemptRosterSeed({
      canWrite: true,
      isAuthenticated: false,
      isPersonalOrganization: true,
      peerUserId: "peer",
    }),
  ).toBe(false);
  expect(
    shouldAttemptRosterSeed({
      canWrite: true,
      isAuthenticated: true,
      isPersonalOrganization: false,
      peerUserId: "peer",
    }),
  ).toBe(false);
  expect(
    shouldAttemptRosterSeed({
      canWrite: false,
      isAuthenticated: false,
      isPersonalOrganization: true,
      peerUserId: null,
    }),
  ).toBe(false);
  for (const peerUserId of [null, "", "   "]) {
    expect(
      shouldAttemptRosterSeed({
        canWrite: true,
        isAuthenticated: true,
        isPersonalOrganization: true,
        peerUserId,
      }),
    ).toBe(false);
  }
});

test("attemptPeerRosterSeed retries ordinary failures but preserves integrity failures", async () => {
  const fixture = fakeRosterSeedActions({ directoryAndGroups: null });
  const transient = new Error("directory is not ready");
  const integrity = new KeyingVerificationError(
    "equivocation",
    "peer identity changed",
  );
  const logged: unknown[] = [];
  const logError = (_message: string, error: unknown) => logged.push(error);

  await expect(
    attemptPeerRosterSeed(
      {
        ...fixture.actions,
        loadDirectoryAndGroups: async () => {
          throw transient;
        },
      },
      "peer",
      "Peer 2",
      { log: () => undefined, logError },
    ),
  ).resolves.toBe("unsettled");
  expect(logged).toEqual([transient]);

  await expect(
    attemptPeerRosterSeed(
      {
        ...fixture.actions,
        loadDirectoryAndGroups: async () => {
          throw integrity;
        },
      },
      "peer",
      "Peer 2",
      { log: () => undefined, logError },
    ),
  ).rejects.toBe(integrity);
  expect(logged).toEqual([transient]);
});

async function runBusyRosterSeed(options?: {
  readonly isCurrent?: (loads: number) => boolean;
  readonly log?: (message: string) => void;
  readonly logError?: (message: string, error: unknown) => void;
}) {
  const fixture = fakeRosterSeedActions({ directoryAndGroups: null });
  let loads = 0;
  jest.useFakeTimers();
  try {
    const pending = attemptPeerRosterSeed(
      {
        ...fixture.actions,
        loadDirectoryAndGroups: async () => {
          loads += 1;
          throw new Error(DATABASE_TRANSACTION_BUSY_MESSAGE);
        },
      },
      "peer",
      "Peer 2",
      {
        log: options?.log ?? (() => undefined),
        logError: options?.logError ?? (() => undefined),
      },
      options?.isCurrent ? () => options.isCurrent?.(loads) ?? true : undefined,
    );
    await jest.advanceTimersByTimeAsync(DATABASE_BUSY_RUN_LIMIT * 100);
    return { loads, outcome: await pending };
  } finally {
    jest.useRealTimers();
  }
}

// #3360: the demo loops gave up after ten failures of any kind, so a run of
// refusals behind another tab's transaction ended the peer bootstrap.
test("a roster seed refused as busy is retried in place, then reported as busy", async () => {
  const logged: string[] = [];
  const reported: unknown[] = [];
  const { loads, outcome } = await runBusyRosterSeed({
    log: (message) => logged.push(message),
    logError: (_message, error) => reported.push(error),
  });
  expect(outcome).toBe("busy");
  expect(loads).toBe(DATABASE_BUSY_RUN_LIMIT);
  expect(logged).toHaveLength(1);
  expect(reported).toEqual([]);
});

test("a busy refusal spends none of a demo loop's attempts", () => {
  expect(
    demoAttemptsAfterFailure(3, new Error(DATABASE_TRANSACTION_BUSY_MESSAGE)),
  ).toBe(3);
  expect(demoAttemptsAfterFailure(3, new Error("offline"))).toBe(4);
});

test("a roster seed stops retrying a busy refusal once its pane moves on", async () => {
  const { loads, outcome } = await runBusyRosterSeed({
    isCurrent: (count) => count < 2,
  });
  expect(outcome).toBe("busy");
  expect(loads).toBe(2);
});

test("an in-flight roster seed does not write after isCurrent becomes false", async () => {
  let current = true;
  const fixture = fakeRosterSeedActions({
    directoryAndGroups: directoryAndGroups({
      memberGroupId: "member-group",
      users: [],
    }),
    members: members([]),
  });
  const baseLoad = fixture.actions.loadDirectoryAndGroups;
  const outcome = await attemptPeerRosterSeed(
    {
      ...fixture.actions,
      loadDirectoryAndGroups: async () => {
        const result = await baseLoad();
        current = false;
        return result;
      },
    },
    "peer",
    "Peer 2",
    { log: () => undefined, logError: () => undefined },
    () => current,
  );
  expect(outcome).toBe("unsettled");
  expect(fixture.calls.addUserToGroup).toBe(0);
  expect(fixture.calls.ensureRosterProfileDocument).toBe(0);
});
