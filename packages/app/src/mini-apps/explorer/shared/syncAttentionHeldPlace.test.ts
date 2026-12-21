import { describe, expect, test } from "bun:test";
import type { PendingWriteQueueItem } from "@tearleads/client-sdk";
import { formatHeldPlacePath } from "../detail/sync/writeQueueItems";
import {
  resolveDocumentAttentionBanner,
  resolveWriteQueueEntryCapabilities,
} from "./syncAttentionPresentation";
import { getConfirmPlaceQuestion } from "./writeQueueLabels";

describe("folder_place_changed confirmation presentation", () => {
  test("formats verified path with unlisted ancestor fallback", () => {
    const path = formatHeldPlacePath(
      {
        containerIds: ["shared-id", "plans-id"],
        containerNames: ["", "Plans"],
        heldPath: "plans-id/shared-id//",
      },
      new Map([["plans-id", "Plans"]]),
    );
    expect(path).toBe("Unlisted folder (shared-id) / Plans");
    expect(getConfirmPlaceQuestion(path).body).toContain(path);
    expect(getConfirmPlaceQuestion(path).dismiss).toBe("Keep waiting");
  });

  test("document banner shows confirm-held-place and hides retry-sync", () => {
    const banner = resolveDocumentAttentionBanner({
      canMove: true,
      canSaveCopy: true,
      hasDiscardableLocalEdits: true,
      hasPendingMove: false,
      heldPlacePath: "Unlisted folder (shared-id) / Plans",
      inTrash: false,
      isDetachedOrganization: false,
      isLocalOnly: false,
      isOrphaned: false,
      syncState: {
        category: "sync-problem",
        heldPlace: {
          containerIds: ["shared-id", "plans-id"],
          containerNames: ["", "Plans"],
          heldPath: "plans-id/shared-id//",
        },
        lastError: null,
        pendingAttachmentBytes: 0,
        pendingAttachmentCount: 0,
        pendingUpdateCount: 1,
        refusalCode: "folder_place_changed",
        status: "blocked",
      },
    });
    expect(banner?.tone).toBe("warning");
    expect(banner?.readOnly).toBe(false);
    expect(banner?.actions).toContain("confirm-held-place");
    expect(banner?.actions).toContain("move-to-folder");
    expect(banner?.actions).toContain("discard-local-edits");
    expect(banner?.actions).not.toContain("retry-sync");
  });

  test("outgoing capabilities allow confirming held place and disable blind retry", () => {
    const now = "2026-04-08T00:00:00.000Z";
    const heldPlace = {
      containerIds: ["shared-id", "plans-id"],
      containerNames: ["Shared Space", "Plans"],
      heldPath: "plans-id/shared-id//",
    };
    const createOp = {
      byteLength: 0,
      category: "sync-problem" as const,
      count: 1,
      createdAt: now,
      kind: "create" as const,
      lastAttemptedAt: null,
      lastError: null,
      refusalCode: "folder_place_changed" as const,
      status: "blocked" as const,
      targetContainerId: "plans-id",
      updatedAt: now,
    };
    const item: PendingWriteQueueItem = {
      category: "sync-problem",
      containerId: "plans-id",
      createdAt: now,
      heldPlace,
      localId: "doc-1",
      name: "Diary",
      namespace: null,
      objectKind: "document",
      operations: [createOp],
      organizationId: "org-1",
      primaryRefusalCode: "folder_place_changed",
      remoteId: null,
      status: "blocked",
      updatedAt: now,
    };

    const caps = resolveWriteQueueEntryCapabilities({
      billingBlocked: false,
      item,
    });
    expect(caps).toMatchObject({
      canConfirmHeldPlace: true,
      canDiscardLocalCopy: true,
      canRetry: false,
    });

    // Even when an item retains an earlier retryable refusal code alongside `heldPlace`,
    // `folder_place_changed` disables blind retry and enables explicit confirmation.
    const withPriorRetryable = resolveWriteQueueEntryCapabilities({
      billingBlocked: false,
      item: {
        ...item,
        operations: [
          {
            ...createOp,
            refusalCode: "two_factor_required",
          },
        ],
        primaryRefusalCode: "two_factor_required",
      },
    });
    expect(withPriorRetryable).toMatchObject({
      canConfirmHeldPlace: true,
      canEnableTwoFactor: true,
      canRetry: false,
    });

    // Held local-only folder creates remain discardable even when a prior
    // transient refusal code (such as two_factor_required) is still attached.
    const heldContainerWithPriorRetryable = resolveWriteQueueEntryCapabilities({
      billingBlocked: false,
      item: {
        ...item,
        localId: "ctr-local-1",
        name: "Subfolder",
        objectKind: "container",
        operations: [
          {
            ...createOp,
            refusalCode: "two_factor_required",
          },
        ],
        primaryRefusalCode: "two_factor_required",
      },
    });
    expect(heldContainerWithPriorRetryable).toMatchObject({
      canConfirmHeldPlace: true,
      canDiscardBlockedContainerCreate: true,
      canEnableTwoFactor: true,
      canRetry: false,
    });
  });
});
