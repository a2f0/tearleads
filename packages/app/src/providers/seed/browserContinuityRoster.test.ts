import { afterEach, expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { createHeadlessApiClient } from "../../../test/helpers/headlessApiClient";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../test/helpers/msw/server";
import { createTestSeedAccounts } from "../../../test/helpers/seedAccountClients";
import { runBrowserContinuitySeed } from "./browserSeedExecution";
import { createSeedRunTraceEmitter } from "./seedRunTrace";
import {
  createSyntheticContinuityReader,
  syntheticContinuitySpec,
} from "./syntheticContinuity.testUtils";

afterEach(resetMockServer, MOCK_SERVER_RESET_TIMEOUT_MS);

/** Two Family members; Elena adds to both notes, Marco to one. */
function rosterSpec() {
  return {
    ...syntheticContinuitySpec(),
    contacts: [
      { fields: { firstName: "Elena", lastName: "Vance" }, id: "elena" },
      { fields: { firstName: "Marco", lastName: "Reyes" }, id: "marco" },
    ],
    folders: [
      {
        grants: [{ access: "write", group: "Family" }],
        name: "Family",
        notes: [
          {
            additions: [
              { author: "elena", text: "Elena: bring the tent." },
              { author: "marco", text: "Marco: book the site." },
            ],
            text: "Family Plan\nGrocery list and weekend schedule.",
          },
          {
            additions: [{ author: "elena", text: "Elena: pack the stove." }],
            text: "Camping\nWhat to pack.",
          },
        ],
      },
    ],
    groups: [{ members: ["elena", "marco"], name: "Family" }],
  };
}

test("runBrowserContinuitySeed with roster accounts admits the members and makes their additions once", async () => {
  useTestApiAppHandlers();
  const ownerDb = await createTestExecSql("continuity-roster-owner");
  const owner = await createHeadlessApiClient(
    ownerDb.execSql,
    "continuity-roster-owner",
  );
  const signal = new AbortController().signal;
  const assetReader = createSyntheticContinuityReader(rosterSpec());
  try {
    const { accounts, opened } = createTestSeedAccounts(signal);
    const traceLines: string[] = [];
    const first = await runBrowserContinuitySeed({
      assetReader,
      continuityAssetsUrl: "/continuity",
      rosterAccounts: accounts,
      sdk: owner,
      signal,
      trace: createSeedRunTraceEmitter({
        emit: (line) => traceLines.push(line),
        kind: "continuity",
        runId: 1,
      }),
    });

    expect(first.details).toContain(
      "Added 2 roster members with derived accounts.",
    );
    expect(first.details).toContain("Granted 1 group folder access.");
    expect(first.details).toContain(
      "Members made 3 additions to shared notes and files.",
    );
    expect(traceLines).toContain(
      "seed run=1 kind=continuity phase=roster-done",
    );
    expect(
      traceLines.some((line) => line.endsWith(" members=2 additions=3")),
    ).toBe(true);
    // Registering a member reads, creates, then reads the account again; one
    // more session then makes the member's identity link and every addition,
    // so Elena's second addition opens nothing new.
    expect(opened).toHaveLength(2 * 4);

    const rerun = createTestSeedAccounts(signal);
    const second = await runBrowserContinuitySeed({
      assetReader,
      continuityAssetsUrl: "/continuity",
      rosterAccounts: rerun.accounts,
      sdk: owner,
      signal,
    });
    expect(second.details).toContain(
      "Members' additions were already in place.",
    );
    expect(second.details.some((line) => line.startsWith("Granted "))).toBe(
      false,
    );
  } finally {
    owner.dispose();
    ownerDb.close();
  }
}, 120_000);
