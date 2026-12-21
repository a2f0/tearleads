import { describe, expect, test } from "bun:test";
import { EXPLORER_LABELS } from "../labels";
import { resolveDocumentAttentionBanner } from "./syncAttentionPresentation";

describe("folder_role_refuted document attention banner", () => {
  test("hides retry-sync and shows the refuted-role explanation", () => {
    const banner = resolveDocumentAttentionBanner({
      canMove: true,
      canSaveCopy: true,
      hasDiscardableLocalEdits: false,
      hasPendingMove: false,
      inTrash: false,
      isDetachedOrganization: false,
      isOrphaned: false,
      syncState: {
        category: "sync-problem",
        lastError: null,
        pendingAttachmentBytes: 0,
        pendingAttachmentCount: 0,
        pendingUpdateCount: 1,
        refusalCode: "folder_role_refuted",
        status: "error",
      },
    });
    expect(banner).not.toBeNull();
    expect(banner?.actions).not.toContain("retry-sync");
    expect(banner?.actions).toContain("inspect-outgoing");
    expect(banner?.description).toBe(
      EXPLORER_LABELS.writeQueueRefusalFolderRoleRefuted,
    );
    expect(banner?.tone).toBe("error");
  });
});
