import { expect, test } from "bun:test";
import { DOCUMENT_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import { runQueuedDocumentMoveFixture } from "../../../../test/helpers/workflows/queuedDocumentMoveFixture";

// A queued document move executes as link-then-unlink. When the organization
// is at the 256 structural carry-node cap, the link leg is refused with 409
// `container_carried_rekey_limit_reached`. The SDK parks the intent out of
// routine structural passes with a distinct message so it does not spam 409s
// on every pass; next launch or manual retry re-arms it once capacity frees up.
test("a document move refused for the carried-rekey cap parks with a distinct message and does not replay", async () => {
  const fixture = await runQueuedDocumentMoveFixture({
    linkFailure: {
      code: DOCUMENT_MUTATION_ERROR_CODES.carriedRekeyLimitReached,
      message: "Organization carried descendant rekey limit reached",
      status: 409,
    },
    passes: 2,
    testDbName: "containerContents-document-move-carried-rekey-limit",
    unlinkAvailable: true,
  });

  expect(fixture.syncedCount).toBe(0);
  expect(fixture.intentRows).toEqual([
    {
      lastError:
        "Remote document move reached the organization carried-rekey limit: Organization carried descendant rekey limit reached (409)",
      syncStatus: "denied",
    },
  ]);
  expect(fixture.pendingIntents).toEqual([]);
  // Pass 1 attempts the link once and parks; pass 2 issues no requests at all.
  expect(
    fixture.passes[0]?.remoteRequests.filter((request) => request === "link"),
  ).toEqual(["link"]);
  expect(fixture.passes[1]?.remoteRequests).toEqual([]);
});
