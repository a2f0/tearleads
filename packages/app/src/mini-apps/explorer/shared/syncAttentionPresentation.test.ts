import { describe, expect, test } from "bun:test";
import {
  type ContainerDocumentObjectSyncState,
  type LocalSyncNotice,
  type SyncRefusalCode,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import {
  item,
  operation,
} from "../../../../test/helpers/explorer/syncPanelFixtures";
import { EXPLORER_LABELS } from "../labels";
import {
  type DocumentAttentionInput,
  getDocumentAttentionActionLabel,
  getDocumentSyncStatusLabel,
  getLocalSyncNoticePresentation,
  getSyncRefusalReasonLabel,
  resolveDocumentAttentionBanner,
  resolveWriteQueueEntryCapabilities,
} from "./syncAttentionPresentation";

function attentionInput(
  overrides: Partial<DocumentAttentionInput> = {},
): DocumentAttentionInput {
  return {
    canMove: true,
    canSaveCopy: true,
    hasDiscardableLocalEdits: true,
    hasPendingMove: false,
    inTrash: false,
    isDetachedOrganization: false,
    isOrphaned: false,
    syncState: syncedContainerDocumentObjectSyncState,
    ...overrides,
  };
}

function syncStateWith(
  overrides: Partial<ContainerDocumentObjectSyncState>,
): ContainerDocumentObjectSyncState {
  return {
    ...syncedContainerDocumentObjectSyncState,
    ...overrides,
  };
}

function bannerFor(
  overrides: Partial<DocumentAttentionInput> = {},
  syncOverrides?: Partial<ContainerDocumentObjectSyncState>,
) {
  return resolveDocumentAttentionBanner(
    attentionInput(
      syncOverrides
        ? { ...overrides, syncState: syncStateWith(syncOverrides) }
        : overrides,
    ),
  );
}

describe("resolveDocumentAttentionBanner", () => {
  test("returns null for a healthy synced document outside Trash", () => {
    expect(bannerFor()).toBeNull();
  });

  test("locks remotely_purged documents read-only and removes move/retry actions", () => {
    expect(
      bannerFor(
        { isOrphaned: true },
        {
          category: "lifecycle",
          refusalCode: "remotely_purged",
          status: "error",
        },
      ),
    ).toMatchObject({
      actions: ["save-copy", "discard-local-copy"],
      readOnly: true,
      title: "Permanently deleted remotely",
      tone: "warning",
    });
  });

  test("a refusal built on another writer's changes asks for a retry instead of promising one", () => {
    const banner = bannerFor(
      {},
      {
        category: "sync-problem",
        refusalCode: "peer_ownership_terminal",
        status: "error",
      },
    );

    // The edit lands on its own once the other writer's device syncs again;
    // Retry and Save a copy stay available meanwhile (and Save a copy recovers
    // safely if the original writer's device is permanently gone).
    expect(banner).toMatchObject({
      description: EXPLORER_LABELS.writeQueueRefusalPeerOwnershipTerminal,
      title: "Sync problem",
      tone: "error",
    });
    expect(banner?.actions).toEqual(
      expect.arrayContaining(["retry-sync", "save-copy"]),
    );
    expect(banner?.description).toContain(
      "It syncs once that writer's device syncs again",
    );
  });

  test("offers Move to folder for active-org orphans, but hides Move for detached-org orphans", () => {
    expect(bannerFor({ isOrphaned: true })).toMatchObject({
      actions: ["move-to-folder", "save-copy", "discard-local-copy"],
      readOnly: true,
      title: "Saved only on this device",
      tone: "warning",
    });
    expect(
      bannerFor({ isDetachedOrganization: true, isOrphaned: true }),
    ).toMatchObject({
      actions: ["save-copy", "discard-local-copy"],
      readOnly: true,
      title: "Organization no longer accessible",
      tone: "warning",
    });
  });

  test("locks write_access_denied read-only and exposes escape hatches", () => {
    expect(
      bannerFor(
        { hasPendingMove: true },
        {
          category: "access-lost",
          refusalCode: "write_access_denied",
          status: "error",
        },
      ),
    ).toMatchObject({
      actions: [
        "save-copy",
        "retry-sync",
        "cancel-move",
        "discard-local-edits",
        "inspect-outgoing",
      ],
      readOnly: true,
      title: "Write access revoked",
      tone: "warning",
    });
  });

  test("renders informational read-only banner with Restore for Trash documents", () => {
    expect(bannerFor({ inTrash: true })).toMatchObject({
      actions: ["restore", "save-copy"],
      readOnly: true,
      title: "In Trash",
      tone: "info",
    });
  });

  test("maps two_factor_required and billing_paused to direct recovery banners", () => {
    expect(
      bannerFor(
        {},
        {
          category: "waiting",
          refusalCode: "two_factor_required",
          status: "blocked",
        },
      ),
    ).toMatchObject({
      actions: ["enable-2fa", "inspect-outgoing"],
      readOnly: false,
      title: "Two-factor authentication required",
      tone: "info",
    });
    expect(
      bannerFor(
        {},
        {
          category: "waiting",
          refusalCode: "billing_paused",
          status: "blocked",
        },
      ),
    ).toMatchObject({
      actions: ["open-billing", "inspect-outgoing"],
      readOnly: false,
      title: "Sync paused for billing",
      tone: "info",
    });
  });

  test("maps limit-exceeded, move refusals, sync-problem, and blocked states", () => {
    const destinationDeleted = bannerFor(
      { hasPendingMove: true },
      {
        category: "limit-exceeded",
        refusalCode: "destination_deleted",
        status: "error",
      },
    );
    expect(destinationDeleted?.title).toBe("Move destination unavailable");
    expect(destinationDeleted?.actions).toContain("cancel-move");

    expect(
      bannerFor(
        { hasPendingMove: true },
        {
          category: "access-lost",
          refusalCode: "move_access_denied",
          status: "error",
        },
      ),
    ).toMatchObject({
      actions: ["retry-sync", "cancel-move", "inspect-outgoing"],
      readOnly: false,
      title: "Move could not complete",
      tone: "warning",
    });

    expect(
      bannerFor(
        {},
        {
          category: "sync-problem",
          refusalCode: "rekey_attempts_exhausted",
          status: "error",
        },
      ),
    ).toMatchObject({
      readOnly: false,
      title: "Sync problem",
      tone: "error",
    });

    expect(
      bannerFor(
        {},
        {
          category: "waiting",
          refusalCode: "folder_move_refused",
          status: "blocked",
        },
      ),
    ).toMatchObject({
      actions: ["inspect-outgoing"],
      description: expect.stringContaining("Cancel that move in Outgoing"),
      readOnly: false,
      title: "Waiting to sync",
      tone: "info",
    });
  });
});

describe("resolveWriteQueueEntryCapabilities", () => {
  test("disables retry and local-edits discard for remotely_purged documents while keeping local-copy escape hatches", () => {
    const caps = resolveWriteQueueEntryCapabilities({
      billingBlocked: false,
      item: item({
        containerId: null,
        operations: [
          operation({
            category: "lifecycle",
            kind: "update",
            refusalCode: "remotely_purged",
            status: "blocked",
          }),
        ],
        primaryRefusalCode: "remotely_purged",
        status: "error",
      }),
    });

    expect(caps).toEqual({
      canCancelContainerMove: false,
      canCancelDocumentMove: false,
      canConfirmHeldPlace: false,
      canDiscardBlockedContainerCreate: false,
      canDiscardLocalCopy: true,
      canDiscardLocalEdits: false,
      canEnableTwoFactor: false,
      canOpenBilling: false,
      canRetry: false,
      canSaveCopy: true,
    });
  });

  test("distinguishes transient container create holds from terminal container create refusals", () => {
    const cases = [
      [null, "awaiting_parent_listing", "waiting", "blocked", false, true],
      [null, "foreign_container_create", "sync-problem", "error", true, false],
      [
        "c-hydrated",
        "foreign_container_create",
        "sync-problem",
        "error",
        true,
        false,
      ],
      [
        "c-hydrated",
        "revalidation_refused",
        "sync-problem",
        "error",
        false,
        false,
      ],
    ] as const;
    for (const [remoteId, code, cat, st, discard, retry] of cases) {
      const caps = resolveWriteQueueEntryCapabilities({
        billingBlocked: false,
        item: item({
          containerId: null,
          objectKind: "container",
          operations: [
            operation({
              category: cat,
              kind: "create",
              refusalCode: code,
              status: "blocked",
            }),
          ],
          primaryRefusalCode: code,
          remoteId,
          status: st,
        }),
      });
      expect(caps.canDiscardBlockedContainerCreate).toBe(discard);
      expect(caps.canRetry).toBe(retry);
    }
  });

  test("enables cancel move, 2FA, and billing actions from typed fields", () => {
    const moveAndAuth = resolveWriteQueueEntryCapabilities({
      billingBlocked: true,
      item: item({
        operations: [
          operation({
            category: "access-lost",
            kind: "move",
            refusalCode: "move_access_denied",
            status: "blocked",
          }),
          operation({
            category: "waiting",
            kind: "update",
            refusalCode: "two_factor_required",
            status: "blocked",
          }),
        ],
        primaryRefusalCode: "move_access_denied",
        status: "error",
      }),
    });

    expect(moveAndAuth.canCancelDocumentMove).toBe(true);
    expect(moveAndAuth.canDiscardLocalEdits).toBe(false);
    expect(moveAndAuth.canEnableTwoFactor).toBe(true);
    expect(moveAndAuth.canOpenBilling).toBe(true);
    expect(moveAndAuth.canRetry).toBe(true);
  });

  test("does not offer Discard local copy for a normal pending document create in a folder", () => {
    const docCreateCapabilities = (
      status: "pending" | "blocked" | "error",
      opStatus: "pending" | "blocked",
      refusalCode: SyncRefusalCode | null,
      category: ContainerDocumentObjectSyncState["category"],
    ) =>
      resolveWriteQueueEntryCapabilities({
        billingBlocked: false,
        item: item({
          containerId: "documents-container",
          operations: [
            operation({
              category,
              kind: "create",
              refusalCode,
              status: opStatus,
            }),
          ],
          primaryRefusalCode: refusalCode,
          remoteId: null,
          status,
        }),
      });

    const pendingCreate = docCreateCapabilities(
      "pending",
      "pending",
      null,
      null,
    );
    expect(pendingCreate.canDiscardLocalCopy).toBe(false);
    expect(pendingCreate.canDiscardLocalEdits).toBe(false);

    const waitingCreate = docCreateCapabilities(
      "blocked",
      "blocked",
      "two_factor_required",
      "waiting",
    );
    expect(waitingCreate.canDiscardLocalCopy).toBe(false);

    const refusedCreate = docCreateCapabilities(
      "error",
      "blocked",
      "write_access_denied",
      "access-lost",
    );
    expect(refusedCreate.canDiscardLocalCopy).toBe(true);
    expect(refusedCreate.canSaveCopy).toBe(true);
    expect(waitingCreate.canSaveCopy).toBe(true);

    const healthyPending = resolveWriteQueueEntryCapabilities({
      billingBlocked: false,
      item: item({
        containerId: "documents-container",
        operations: [operation({ kind: "update", status: "pending" })],
        status: "pending",
      }),
    });
    expect(healthyPending.canSaveCopy).toBe(false);

    const foreignDocCreate = docCreateCapabilities(
      "error",
      "pending",
      "foreign_document_create",
      "sync-problem",
    );
    expect(foreignDocCreate.canRetry).toBe(false);
    expect(foreignDocCreate.canSaveCopy).toBe(true);
    expect(foreignDocCreate.canDiscardLocalCopy).toBe(true);
    const foreignState = syncStateWith({
      category: "sync-problem",
      pendingUpdateCount: 1,
      refusalCode: "foreign_document_create",
      status: "error",
    });
    expect(
      resolveDocumentAttentionBanner(
        attentionInput({
          hasDiscardableLocalEdits: false,
          syncState: foreignState,
        }),
      ),
    ).toEqual({
      actions: ["save-copy", "discard-local-copy", "inspect-outgoing"],
      description: EXPLORER_LABELS.writeQueueRefusalForeignDocumentCreate,
      readOnly: false,
      title: "Cannot sync this copy",
      tone: "error",
    });
    const orphanedForeign = resolveDocumentAttentionBanner(
      attentionInput({ isOrphaned: true, syncState: foreignState }),
    );
    expect(orphanedForeign?.readOnly).toBe(true);
    expect(orphanedForeign?.actions).toContain("move-to-folder");
    const trashedForeign = resolveDocumentAttentionBanner(
      attentionInput({ inTrash: true, syncState: foreignState }),
    );
    expect(trashedForeign?.readOnly).toBe(true);
    expect(trashedForeign?.actions).toContain("restore");
    expect(trashedForeign?.title).toBe("In Trash");
  });
});

describe("labels and local sync notices", () => {
  test("maps local sync notices, sync statuses, refusal codes, and action labels", () => {
    const notice: LocalSyncNotice = {
      createdAt: "2026-07-17T12:00:00.000Z",
      id: "notice-1",
      kind: "container_move_reverted",
      message: "",
      objectId: "container-1",
      organizationId: "org-1",
      refusalCode: "destination_deleted",
    };
    expect(getLocalSyncNoticePresentation(notice)).toEqual({
      description: EXPLORER_LABELS.writeQueueRefusalDestinationDeleted,
      title: "Folder move reverted",
      tone: "warning",
    });
    expect(getDocumentSyncStatusLabel("blocked")).toBe(
      EXPLORER_LABELS.writeQueueBlockedStatus,
    );
    expect(getDocumentAttentionActionLabel("enable-2fa")).toBe(
      EXPLORER_LABELS.writeQueueEnableTwoFactorAction,
    );
    expect(getSyncRefusalReasonLabel("server_rejected")).toBeNull();
    expect(getSyncRefusalReasonLabel("request_too_large")).toBe(
      EXPLORER_LABELS.writeQueueRefusalRequestTooLarge,
    );
  });
});
