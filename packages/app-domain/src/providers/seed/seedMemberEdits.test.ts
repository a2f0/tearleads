import { expect, test } from "bun:test";
import type { SeedAccountSession } from "./seedAccountHost";
import type { SeedRun } from "./seedDocument";
import { editAsMember } from "./seedMemberEdits";
import { createSeedAbortError } from "./seedSession";

test("a member edit in a cancelled run stops before opening the document", async () => {
  const controller = new AbortController();
  controller.abort(createSeedAbortError());
  const touched: string[] = [];
  // Any read of the member's SDK means the edit went on after cancel.
  const member = new Proxy({} as SeedAccountSession, {
    get(_target, property) {
      touched.push(String(property));
      throw new Error(`read member.${String(property)} after cancel`);
    },
  });
  // Only the owner's organization and the run's signal are read first.
  const run = {
    session: {
      sdk: { session: { organizationId: "org-owner" } },
      signal: controller.signal,
    },
  } as unknown as SeedRun;
  let edited = false;
  await expect(
    editAsMember(
      run,
      {
        accounts: {
          identityLinkUrl: "https://app.example",
          registerAccount: async () => {
            throw new Error("not registering");
          },
          withSession: async (_key, work) => work(member),
        },
        memberRecoveryKey: (contactId) => `key-${contactId}`,
      },
      { documentId: "doc", folderId: "folder", key: "family-plan" },
      "rosa",
      async () => {
        edited = true;
        return true;
      },
    ),
  ).rejects.toThrow(createSeedAbortError().message);
  expect(touched).toEqual([]);
  expect(edited).toBe(false);
});
