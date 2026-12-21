import { expect, test } from "bun:test";
import { getLocalSyncNoticePresentation } from "./syncAttentionPresentation";

test("a notice on folders that a key change left out shows the text it comes with", () => {
  const message = "The server says that folders you shared were deleted.";
  expect(
    getLocalSyncNoticePresentation({
      createdAt: "2026-12-19T12:00:00.000Z",
      id: "folders_left_out:org-1",
      kind: "folders_left_out",
      message,
      objectId: "org-1",
      organizationId: "org-1",
      refusalCode: "server_rejected",
    }),
  ).toEqual({
    description: message,
    title: "Deleted folders kept their old keys",
    tone: "warning",
  });
});
