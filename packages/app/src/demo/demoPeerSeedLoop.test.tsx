import { describe, expect, jest, test } from "bun:test";
import { DATABASE_BUSY_RUN_LIMIT } from "@tearleads/client-sdk/sqlite";
import { KeyingVerificationError } from "@tearleads/crypto";
import { DATABASE_TRANSACTION_BUSY_MESSAGE } from "@tearleads/sqlite-worker/types";
import { act, waitFor } from "@testing-library/react";
import {
  type DemoPeerOptions,
  emptyRosterFixture,
  renderDemoPeer,
  settleDemoPeer,
  settledRosterFixture,
} from "../../test/helpers/demo/renderDemoPeer";
import { undoAfterEach } from "../../test/helpers/undoAfterEach";

const restores = undoAfterEach();

const SEEDERS = [
  {
    gaveUp:
      "Demo peer bootstrap: gave up seeding the peer roster entry after 10 attempts.",
    name: "roster",
    seedWith: (attempt: () => Promise<never>): DemoPeerOptions => ({
      actions: {
        ...emptyRosterFixture().actions,
        loadDirectoryAndGroups: attempt,
      },
    }),
    stopped:
      "Demo peer bootstrap: stopped roster seeding after an identity integrity failure.",
  },
  {
    gaveUp:
      "Demo peer bootstrap: gave up sharing Peer 1 root with Peer 2 after 10 attempts.",
    name: "root share",
    seedWith: (attempt: () => Promise<never>): DemoPeerOptions => ({
      actions: settledRosterFixture().actions,
      shareWithUser: attempt,
    }),
    stopped:
      "Demo peer bootstrap: stopped root share seeding after an identity integrity failure.",
  },
];

describe.each(SEEDERS)(
  "the $name seed loop",
  ({ gaveUp, seedWith, stopped }) => {
    /** Renders a seeder whose attempts all fail, and counts them. */
    async function renderFailing(error: Error, until?: Promise<void>) {
      jest.useFakeTimers();
      restores.push(() => void jest.useRealTimers());
      const errors: Array<readonly [string, unknown]> = [];
      let attempts = 0;
      const pane = renderDemoPeer(restores, {
        ...seedWith(async () => {
          attempts += 1;
          await until;
          throw error;
        }),
        logError: (message, cause) => errors.push([message, cause]),
      });
      const wait = (ms: number) =>
        act(async () => {
          await jest.advanceTimersByTimeAsync(ms);
        });
      await wait(0);
      return { attempts: () => attempts, errors, pane, wait };
    }

    test("tries again every two seconds, ten times in all", async () => {
      const { attempts, errors, wait } = await renderFailing(
        new Error("not ready"),
      );
      expect(attempts()).toBe(1);
      await wait(1_999);
      expect(attempts()).toBe(1);
      await wait(1);
      expect(attempts()).toBe(2);
      await wait(60_000);
      expect(attempts()).toBe(10);
      expect(errors).toHaveLength(11);
      expect(errors.at(-1)).toEqual([gaveUp, undefined]);
    });

    test("does not count attempts that another tab kept busy", async () => {
      const { attempts, errors, wait } = await renderFailing(
        new Error(DATABASE_TRANSACTION_BUSY_MESSAGE),
      );
      await wait(60_000);
      expect(attempts()).toBeGreaterThan(10 * DATABASE_BUSY_RUN_LIMIT);
      expect(errors).toEqual([]);
    });

    test("stops at an identity that does not verify", async () => {
      const error = new KeyingVerificationError("equivocation", "changed");
      const { attempts, errors, wait } = await renderFailing(error);
      await wait(60_000);
      expect(attempts()).toBe(1);
      expect(errors).toEqual([[stopped, error]]);
    });

    test("reports such an identity also after the pane closed", async () => {
      const error = new KeyingVerificationError("equivocation", "changed");
      const answer = Promise.withResolvers<void>();
      const { errors, pane, wait } = await renderFailing(error, answer.promise);
      pane.unmount();
      answer.resolve();
      await wait(0);
      expect(errors).toEqual([[stopped, error]]);
    });

    test("stops when the pane closes", async () => {
      const { attempts, pane, wait } = await renderFailing(
        new Error("not ready"),
      );
      pane.unmount();
      await wait(60_000);
      expect(attempts()).toBe(1);
    });
  },
);

test("a roster that settled is not seeded again for the same peer", async () => {
  const { actions } = settledRosterFixture();
  let loads = 0;
  const counted = () => ({
    ...actions,
    loadDirectoryAndGroups: () => {
      loads += 1;
      return actions.loadDirectoryAndGroups();
    },
  });
  const pane = renderDemoPeer(restores, { actions: counted() });
  await waitFor(() => expect(loads).toBe(1));
  await settleDemoPeer();
  pane.replaceActions(counted());
  await settleDemoPeer();
  expect(loads).toBe(1);
});
