import { describe, expect, test } from "bun:test";
import type { Tearleads } from "../../Tearleads";
import { fakeWorkflowEngine } from "../engineWorkflowFake.testFixtures";
import {
  listEngineAccessiblePendingBlobDeletions,
  listEnginePendingBlobDeletions,
} from "./enginePendingBlobDeletions";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const BLOB_ID = "22222222-2222-4222-8222-222222222222";

const VALID_PAGE = {
  blobs: [
    {
      blobId: BLOB_ID,
      byteLength: 512,
      dereferencedAt: "2026-11-12T10:00:00.000Z",
      eligibleAfter: "2026-11-13T10:00:00.000Z",
      objectDeleteAttemptedAt: null,
      organizationId: ORG_ID,
      prunedAt: null,
      reclaimAttemptedAt: null,
      status: "grace-period" as const,
    },
  ],
  nextAfterId: "m1/cursor",
};

describe("enginePendingBlobDeletions", () => {
  test("dispatches accessible and admin operations and parses the response", async () => {
    const engine = fakeWorkflowEngine({ describe: () => ({}) });

    const accessiblePromise = listEngineAccessiblePendingBlobDeletions(
      engine.client,
      ORG_ID,
      { cursor: "m1/prev", limit: 25 },
    );
    await Bun.sleep(0);
    engine.end("listAccessiblePendingBlobDeletions", {
      data: VALID_PAGE,
      kind: "remoteOrgWorkflow",
      ok: true,
    });
    expect(await accessiblePromise).toEqual({ data: VALID_PAGE, ok: true });

    const adminPromise = listEnginePendingBlobDeletions(engine.client, ORG_ID, {
      limit: 10,
    });
    await Bun.sleep(0);
    engine.end("listPendingBlobDeletions", {
      data: VALID_PAGE,
      kind: "remoteOrgWorkflow",
      ok: true,
    });
    expect(await adminPromise).toEqual({ data: VALID_PAGE, ok: true });
    expect(engine.dispatched).toEqual([
      "listAccessiblePendingBlobDeletions",
      "listPendingBlobDeletions",
    ]);
  });

  test("suppresses in-flight replies with null status when local sign-in changes", async () => {
    let signedIn = true;
    const engine = fakeWorkflowEngine({ describe: () => ({}) });
    const tearleads = {
      session: { captureSignIn: () => () => signedIn },
    } as unknown as Tearleads;

    const pending = listEngineAccessiblePendingBlobDeletions(
      engine.client,
      ORG_ID,
      {},
      { tearleads },
    );
    await Bun.sleep(0);
    signedIn = false;
    engine.end("listAccessiblePendingBlobDeletions", {
      data: VALID_PAGE,
      kind: "remoteOrgWorkflow",
      ok: true,
    });

    expect(await pending).toEqual({
      message: "Session changed while loading pending deletions.",
      ok: false,
      status: null,
    });
  });

  test("preserves HTTP denial status from engine remote workflow errors", async () => {
    const engine = fakeWorkflowEngine({ describe: () => ({}) });
    const pending = listEngineAccessiblePendingBlobDeletions(
      engine.client,
      ORG_ID,
    );
    await Bun.sleep(0);
    engine.end("listAccessiblePendingBlobDeletions", {
      error: "Organization access denied",
      kind: "remoteOrgWorkflow",
      ok: false,
      status: 403,
    });

    expect(await pending).toEqual({
      message: "Organization access denied",
      ok: false,
      status: 403,
    });
  });
});
