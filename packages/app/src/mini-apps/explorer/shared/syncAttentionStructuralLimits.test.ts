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
      description: EXPECTED_CARRIED_REKEY_COPY,
      title: "Folder move reverted",
      tone: "warning",
    });
  });

  test.each(["path_too_deep", "carried_rekey_limit_reached"] as const)(
    "hides Retry sync for %s across write-queue entries while preserving Cancel move",
    (refusalCode) => {
      const movedFolder = resolveWriteQueueEntryCapabilities({
        billingBlocked: false,
        item: item({
          category: "limit-exceeded",
          objectKind: "container",
          operations: [
            operation({
              category: "limit-exceeded",
              kind: "move",
              lastError: "structural limit",
              refusalCode,
              status: "blocked",
            }),
          ],
          primaryRefusalCode: refusalCode,
          status: "blocked",
        }),
      });
      expect(movedFolder.canRetry).toBe(false);
      expect(movedFolder.canCancelContainerMove).toBe(true);

      const createdFolder = resolveWriteQueueEntryCapabilities({
        billingBlocked: false,
        item: item({
          category: "limit-exceeded",
          objectKind: "container",
          operations: [
            operation({
              category: "limit-exceeded",
              kind: "create",
              refusalCode,
              status: "blocked",
            }),
          ],
          primaryRefusalCode: refusalCode,
          remoteId: null,
          status: "blocked",
        }),
      });
      expect(createdFolder.canRetry).toBe(false);
      expect(createdFolder.canDiscardBlockedContainerCreate).toBe(true);

      const movedDocument = resolveWriteQueueEntryCapabilities({
        billingBlocked: false,
        item: item({
          category: "limit-exceeded",
          objectKind: "document",
          operations: [
            operation({
              category: "limit-exceeded",
              kind: "move",
              refusalCode,
              status: "blocked",
            }),
          ],
          primaryRefusalCode: refusalCode,
          status: "blocked",
        }),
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

  test("Outgoing detail prefers the plain-English refusal advice over raw engine lastError", () => {
    const folderMove = item({
      category: "limit-exceeded",
      objectKind: "container",
      operations: [
        operation({
          category: "limit-exceeded",
          kind: "move",
          lastError:
            "moving this folder exceeds the maximum descendant rekey limit",
          refusalCode: "carried_rekey_limit_reached",
          status: "blocked",
        }),
      ],
      primaryRefusalCode: "carried_rekey_limit_reached",
      status: "blocked",
    });
    expect(getWriteQueueItemDetail(folderMove)).toBe(
      EXPECTED_CARRIED_REKEY_COPY,
    );
  });
});
