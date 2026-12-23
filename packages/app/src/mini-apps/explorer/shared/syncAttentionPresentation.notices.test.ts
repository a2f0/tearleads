import { expect, test } from "bun:test";
import { getLocalSyncNoticePresentation } from "./syncAttentionPresentation";

test.each([
  ["folders_left_out", "Deleted folders kept their old keys"],
  ["group_change_not_made", "A change of a group was not made"],
] as const)("a notice of %s shows the text it comes with", (kind, title) => {
  const message = "The text that the engine wrote.";
  expect(
    getLocalSyncNoticePresentation({
      createdAt: "2026-12-19T12:00:00.000Z",
      id: `${kind}:org-1`,
      kind,
      message,
      objectId: "org-1",
      organizationId: "org-1",
      refusalCode: "server_rejected",
    }),
  ).toEqual({ description: message, title, tone: "warning" });
});
