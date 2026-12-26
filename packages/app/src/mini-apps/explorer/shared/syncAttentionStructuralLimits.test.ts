import { describe, expect, test } from "bun:test";
import {
  type LocalSyncNotice,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import {
  item,
  operation,
} from "../../../../test/helpers/explorer/syncPanelFixtures";
import { getWriteQueueItemDetail } from "../detail/sync/writeQueueItems";
import { EXPLORER_LABELS } from "../labels";
import {
  getLocalSyncNoticePresentation,
  getSyncRefusalReasonLabel,
  resolveDocumentAttentionBanner,
  resolveWriteQueueEntryCapabilities,
} from "./syncAttentionPresentation";

const EXPECTED_CARRIED_REKEY_COPY =
  "This folder reached its limit for folders that contain shared folders. Cancel the move, or move this folder to the top level instead.";

describe("terminal structural limits (path_too_deep and carried_rekey_limit_reached)", () => {
  test("carried_rekey_limit_reached explains the shared-folder limit and move remedies", () => {
    expect(EXPLORER_LABELS.writeQueueRefusalCarriedRekeyLimitReached).toBe(
      EXPECTED_CARRIED_REKEY_COPY,
    );
    expect(getSyncRefusalReasonLabel("carried_rekey_limit_reached")).toBe(
      EXPECTED_CARRIED_REKEY_COPY,
    );

    const notice: LocalSyncNotice = {
      createdAt: "2026-07-17T12:00:00.000Z",
      id: "notice-rekey-limit",
      kind: "container_move_reverted",
      message:
        "Folder move was reverted because moving this folder exceeds the maximum descendant rekey limit.",
      objectId: "container-1",
      organizationId: "org-1",
      refusalCode: "carried_rekey_limit_reached",
    };
    expect(getLocalSyncNoticePresentation(notice)).toEqual({
      description: EXPLORER_LABELS.writeQueueRevertedCarriedRekeyLimitReached,
      title: "Folder move reverted",
      tone: "warning",
    });
  });

  const limitEntry = (
    objectKind: "container" | "document",
    kind: "create" | "move",
    refusalCode: "path_too_deep" | "carried_rekey_limit_reached",
    extra?: {
      readonly lastError?: string;
      readonly leadingOps?: ReturnType<typeof operation>[];
      readonly remoteId?: string | null;
    },
  ) =>
    item({
      category: "limit-exceeded",
      objectKind,
      operations: [
        ...(extra?.leadingOps ?? []),
        operation({
          category: "limit-exceeded",
          kind,
          ...(extra?.lastError ? { lastError: extra.lastError } : {}),
          refusalCode,
          status: "blocked",
        }),
      ],
      primaryRefusalCode: refusalCode,
      ...(extra?.remoteId !== undefined ? { remoteId: extra.remoteId } : {}),
      status: "blocked",
    });

  test.each(["path_too_deep", "carried_rekey_limit_reached"] as const)(
    "hides Retry sync for %s across write-queue entries while preserving Cancel move",
    (refusalCode) => {
      const movedFolder = resolveWriteQueueEntryCapabilities({
        billingBlocked: false,
        item: limitEntry("container", "move", refusalCode, {
          lastError: "structural limit",
        }),
      });
      expect(movedFolder.canRetry).toBe(false);
      expect(movedFolder.canCancelContainerMove).toBe(true);

      const createdFolder = resolveWriteQueueEntryCapabilities({
        billingBlocked: false,
        item: limitEntry("container", "create", refusalCode, {
          remoteId: null,
        }),
      });
      expect(createdFolder.canRetry).toBe(false);
      expect(createdFolder.canDiscardBlockedContainerCreate).toBe(true);

      const movedDocument = resolveWriteQueueEntryCapabilities({
        billingBlocked: false,
        item: limitEntry("document", "move", refusalCode),
      });
      expect(movedDocument.canRetry).toBe(false);
      expect(movedDocument.canCancelDocumentMove).toBe(true);
    },
  );

  test.each([
    ["path_too_deep", EXPLORER_LABELS.writeQueueEntryReasonPathTooDeep],
    ["carried_rekey_limit_reached", EXPECTED_CARRIED_REKEY_COPY],
  ] as const)(
    "hides retry-sync in document attention banners for %s regardless of category",
    (refusalCode, expectedDescription) => {
      for (const category of ["limit-exceeded", "sync-problem"] as const) {
        const banner = resolveDocumentAttentionBanner({
          canMove: true,
          canSaveCopy: true,
          hasDiscardableLocalEdits: false,
          hasPendingMove: true,
          inTrash: false,
          isDetachedOrganization: false,
          isOrphaned: false,
          syncState: {
            ...syncedContainerDocumentObjectSyncState,
            category,
            refusalCode,
            status: "error",
          },
        });
        expect(banner).not.toBeNull();
        expect(banner?.actions).not.toContain("retry-sync");
        expect(banner?.actions).toContain("cancel-move");
        expect(banner?.description).toContain(expectedDescription);
      }
    },
  );

  test("blob_bytes_missing omits discard-local-edits and keeps retry-sync only while writes are pending", () => {
    const emptyQueueBanner = resolveDocumentAttentionBanner({
      canMove: true,
      canSaveCopy: true,
      hasDiscardableLocalEdits: true,
      hasPendingMove: false,
      inTrash: false,
      isDetachedOrganization: false,
      isOrphaned: false,
      syncState: {
        ...syncedContainerDocumentObjectSyncState,
        category: "sync-problem",
        refusalCode: "blob_bytes_missing",
        status: "blocked",
      },
    });
    expect(emptyQueueBanner?.actions).not.toContain("retry-sync");
    expect(emptyQueueBanner?.actions).not.toContain("discard-local-edits");
    expect(emptyQueueBanner?.description).toBe(
      EXPLORER_LABELS.writeQueueRefusalBlobBytesMissing,
    );

    const pendingEditBanner = resolveDocumentAttentionBanner({
      canMove: true,
      canSaveCopy: true,
      hasDiscardableLocalEdits: true,
      hasPendingMove: false,
      inTrash: false,
      isDetachedOrganization: false,
      isOrphaned: false,
      syncState: {
        ...syncedContainerDocumentObjectSyncState,
        category: "sync-problem",
        pendingUpdateCount: 1,
        refusalCode: "blob_bytes_missing",
        status: "blocked",
      },
    });
    expect(pendingEditBanner?.actions).toContain("retry-sync");
    expect(pendingEditBanner?.actions).not.toContain("discard-local-edits");
  });

  test("Outgoing detail prefers plain-English primaryRefusalCode over raw errors and lower-priority earlier ops", () => {
    const rawLimitErr =
      "moving this folder exceeds the maximum descendant rekey limit";
    const folderMove = limitEntry(
      "container",
      "move",
      "carried_rekey_limit_reached",
      { lastError: rawLimitErr },
    );
    expect(getWriteQueueItemDetail(folderMove)).toBe(
      EXPECTED_CARRIED_REKEY_COPY,
    );

    const mixedEntry = limitEntry(
      "container",
      "move",
      "carried_rekey_limit_reached",
      {
        lastError: rawLimitErr,
        leadingOps: [
          operation({
            category: "waiting",
            kind: "update",
            lastError: null,
            refusalCode: "two_factor_required",
            status: "blocked",
          }),
        ],
      },
    );
    expect(getWriteQueueItemDetail(mixedEntry)).toBe(
      EXPECTED_CARRIED_REKEY_COPY,
    );

    const serverRejectedEntry = item({
      category: "sync-problem",
      objectKind: "container",
      operations: [
        operation({
          category: "waiting",
          kind: "update",
          lastError: null,
          refusalCode: "two_factor_required",
          status: "blocked",
        }),
        operation({
          category: "sync-problem",
          kind: "move",
          lastError: "Server rejected move target",
          refusalCode: "server_rejected",
          status: "blocked",
        }),
      ],
      primaryRefusalCode: "server_rejected",
      status: "blocked",
    });
    expect(getWriteQueueItemDetail(serverRejectedEntry)).toBe(
      "Server rejected move target",
    );
  });
});
