import { describe, expect, mock, test } from "bun:test";
import type { EngineWasmSyncStatus } from "@tearleads/client-sdk";
import { act, fireEvent, render } from "@testing-library/react";
import {
  LogProvider,
  useLog,
  useStorageFullAlert,
} from "../../providers/logging/LogProvider";
import { selectStorageFullLaneKeys } from "../../providers/sdk/useDomainSyncSnapshot";
import {
  STORAGE_FULL_RECOVERY_DESCRIPTION,
  STORAGE_FULL_RECOVERY_TITLE,
} from "../../utils/storageFullRecovery";
import { StorageFullPaneBannerView } from "./StorageFullPaneBanner";

function makeSyncStatus(
  overrides: Partial<EngineWasmSyncStatus> = {},
): EngineWasmSyncStatus {
  return {
    activeForegroundWorkflowIds: [],
    activeHttpRequestIds: [],
    authenticated: true,
    canStartExclusive: true,
    canStartForegroundConcurrent: true,
    credentialsInstalled: true,
    discoveryHttpInFlight: false,
    effects: [],
    lastLaneErrors: {},
    lastWorkflowResult: null,
    lifecycle: "active",
    organizationMemberships: [],
    organizationMembershipsRevision: null,
    pendingAttachmentSyncs: [],
    pendingDocumentSyncs: [],
    pendingHttpRequestId: null,
    primaryAttention: null,
    realtimeState: "acknowledged",
    renewedSessionWorkflowId: null,
    rootListingConfirmed: true,
    rootListingConfirmedAt: null,
    rootListingConfirmedGeneration: 1,
    rootRefreshInProgress: false,
    sessionStanding: "usable",
    treeReady: true,
    ...overrides,
  };
}

function StorageFullHarness({
  onOpenStorage,
  syncStorageFullLaneKeys = [],
  userId = "user-1",
}: {
  readonly onOpenStorage: () => void;
  readonly syncStorageFullLaneKeys?: ReadonlyArray<string>;
  readonly userId?: string | null;
}) {
  const { logError } = useLog();
  const alert = useStorageFullAlert();
  return (
    <div>
      <button
        onClick={() =>
          logError("Failed to save note", new Error("ordinary error"))
        }
        type="button"
      >
        Trigger ordinary error
      </button>
      <button
        onClick={() =>
          logError(
            "Failed to save note",
            new Error(
              "[RESOURCE_EXHAUSTED] [storage_full] storage full: SQLITE_FULL",
            ),
          )
        }
        type="button"
      >
        Trigger storage full
      </button>
      <button
        onClick={() =>
          logError(
            "Failed to attach file",
            new DOMException("Origin quota exceeded", "QuotaExceededError"),
          )
        }
        type="button"
      >
        Trigger quota exceeded
      </button>
      <StorageFullPaneBannerView
        logVisible={alert.visible}
        onDismissLog={alert.dismiss}
        onOpenStorage={onOpenStorage}
        syncStorageFullLaneKeys={syncStorageFullLaneKeys}
        userId={userId}
      />
    </div>
  );
}

describe("selectStorageFullLaneKeys", () => {
  test("extracts sorted lane keys from background sync lastLaneErrors and ignores unrelated errors", () => {
    expect(selectStorageFullLaneKeys(null)).toEqual([]);
    expect(
      selectStorageFullLaneKeys(
        makeSyncStatus({
          lastLaneErrors: {
            "doc:d1": "network timeout",
            "doc:d2": "[backup_session_limit] too many sessions",
          },
          primaryAttention: "folder_key_not_renewed",
        }),
      ),
    ).toEqual([]);

    expect(
      selectStorageFullLaneKeys(
        makeSyncStatus({
          lastLaneErrors: {
            "doc:d1": "storage full: SQLITE_FULL: database or disk is full",
            "doc:d2": "network timeout",
          },
        }),
      ),
    ).toEqual(["doc:d1"]);

    expect(
      selectStorageFullLaneKeys(
        makeSyncStatus({
          lastLaneErrors: {
            "doc:d1": "storage full: SQLITE_FULL",
            "blob:b1":
              "savepoint rollback failed (storage full: SQLITE_IOERR) after error: write aborted",
          },
        }),
      ),
    ).toEqual(["blob:b1", "doc:d1"]);
  });
});

describe("StorageFullPaneBanner", () => {
  test("surfaces actionable recovery banner on foreground storage-full errors, supports dismiss and re-raise, and opens Storage", () => {
    const onOpenStorage = mock(() => undefined);
    const view = render(
      <LogProvider>
        <StorageFullHarness onOpenStorage={onOpenStorage} />
      </LogProvider>,
    );

    expect(view.queryByRole("alert")).toBeNull();

    act(() => {
      fireEvent.click(view.getByText("Trigger ordinary error"));
    });
    expect(view.queryByRole("alert")).toBeNull();

    act(() => {
      fireEvent.click(view.getByText("Trigger storage full"));
    });
    const alert = view.getByRole("alert");
    expect(alert.textContent).toContain(STORAGE_FULL_RECOVERY_TITLE);
    expect(alert.textContent).toContain(STORAGE_FULL_RECOVERY_DESCRIPTION);

    act(() => {
      fireEvent.click(view.getByRole("button", { name: "Dismiss" }));
    });
    expect(view.queryByRole("alert")).toBeNull();

    // A subsequent quota failure re-surfaces the banner.
    act(() => {
      fireEvent.click(view.getByText("Trigger quota exceeded"));
    });
    expect(view.getByRole("alert").textContent).toContain(
      STORAGE_FULL_RECOVERY_TITLE,
    );

    act(() => {
      fireEvent.click(view.getByRole("button", { name: "Open Storage" }));
    });
    expect(onOpenStorage).toHaveBeenCalledTimes(1);
    expect(view.queryByRole("alert")).toBeNull();
  });

  test("stays dismissed across partial recovery, re-raises on re-failure after recovery or new lane, and resets on account switch", () => {
    const onOpenStorage = mock(() => undefined);
    const bothLanes = selectStorageFullLaneKeys(
      makeSyncStatus({
        lastLaneErrors: {
          "blob:b1": "QuotaExceededError: origin quota exceeded",
          "doc:d1": "storage full: SQLITE_FULL",
        },
      }),
    );
    const view = render(
      <StorageFullPaneBannerView
        logVisible={false}
        onDismissLog={() => undefined}
        onOpenStorage={onOpenStorage}
        syncStorageFullLaneKeys={bothLanes}
        userId="user-1"
      />,
    );

    expect(view.getByRole("alert").textContent).toContain(
      STORAGE_FULL_RECOVERY_TITLE,
    );

    act(() => {
      fireEvent.click(view.getByRole("button", { name: "Dismiss" }));
    });
    expect(view.queryByRole("alert")).toBeNull();

    // Partial recovery (blob:b1 recovered, doc:d1 still failing with a changed
    // error string) must NOT re-raise the dismissed banner.
    const docOnly = selectStorageFullLaneKeys(
      makeSyncStatus({
        lastLaneErrors: {
          "doc:d1": "storage full: ENOSPC",
        },
      }),
    );
    view.rerender(
      <StorageFullPaneBannerView
        logVisible={false}
        onDismissLog={() => undefined}
        onOpenStorage={onOpenStorage}
        syncStorageFullLaneKeys={docOnly}
        userId="user-1"
      />,
    );
    expect(view.queryByRole("alert")).toBeNull();

    // Once blob:b1 fails again after having recovered, the banner returns.
    view.rerender(
      <StorageFullPaneBannerView
        logVisible={false}
        onDismissLog={() => undefined}
        onOpenStorage={onOpenStorage}
        syncStorageFullLaneKeys={bothLanes}
        userId="user-1"
      />,
    );
    expect(view.getByRole("alert").textContent).toContain(
      STORAGE_FULL_RECOVERY_TITLE,
    );

    act(() => {
      fireEvent.click(view.getByRole("button", { name: "Dismiss" }));
    });
    expect(view.queryByRole("alert")).toBeNull();

    // Switching accounts resets dismissal for the next signed-in user.
    view.rerender(
      <StorageFullPaneBannerView
        logVisible={false}
        onDismissLog={() => undefined}
        onOpenStorage={onOpenStorage}
        syncStorageFullLaneKeys={bothLanes}
        userId="user-2"
      />,
    );
    expect(view.getByRole("alert").textContent).toContain(
      STORAGE_FULL_RECOVERY_TITLE,
    );
  });

  test("respects hidden prop when mobile keyboard is visible", () => {
    const view = render(
      <StorageFullPaneBannerView
        hidden
        logVisible
        onDismissLog={() => undefined}
        onOpenStorage={() => undefined}
        syncStorageFullLaneKeys={[]}
        userId="user-1"
      />,
    );
    const wrapper = view.container.querySelector(
      ".security-incident-pane-banner",
    );
    expect(wrapper?.hasAttribute("hidden")).toBe(true);
  });
});
