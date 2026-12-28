import { describe, expect, mock, test } from "bun:test";
import type { EngineWasmSyncStatus } from "@tearleads/client-sdk";
import { act, fireEvent, render } from "@testing-library/react";
import {
  LogProvider,
  useLog,
  useStorageFullAlert,
} from "../../providers/logging/LogProvider";
import { selectStorageFullLaneKey } from "../../providers/sdk/useDomainSyncSnapshot";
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
  syncStorageFullKey = null,
  userId = "user-1",
}: {
  readonly onOpenStorage: () => void;
  readonly syncStorageFullKey?: string | null;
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
        syncStorageFullKey={syncStorageFullKey}
        userId={userId}
      />
    </div>
  );
}

describe("selectStorageFullLaneKey", () => {
  test("extracts deterministic key from background sync lastLaneErrors and ignores unrelated errors", () => {
    expect(selectStorageFullLaneKey(null)).toBeNull();
    expect(
      selectStorageFullLaneKey(
        makeSyncStatus({
          lastLaneErrors: {
            "doc:d1": "network timeout",
            "doc:d2": "[backup_session_limit] too many sessions",
          },
          primaryAttention: "folder_key_not_renewed",
        }),
      ),
    ).toBeNull();

    const single = selectStorageFullLaneKey(
      makeSyncStatus({
        lastLaneErrors: {
          "doc:d1": "storage full: SQLITE_FULL: database or disk is full",
          "doc:d2": "network timeout",
        },
      }),
    );
    expect(single).toBe(
      "doc:d1=storage full: SQLITE_FULL: database or disk is full",
    );

    const orderedA = selectStorageFullLaneKey(
      makeSyncStatus({
        lastLaneErrors: {
          "blob:b1": "QuotaExceededError: quota exceeded",
          "doc:d1": "storage full: SQLITE_FULL",
        },
      }),
    );
    const orderedB = selectStorageFullLaneKey(
      makeSyncStatus({
        lastLaneErrors: {
          "doc:d1": "storage full: SQLITE_FULL",
          "blob:b1": "QuotaExceededError: quota exceeded",
        },
      }),
    );
    expect(orderedA).toBe(orderedB);
    expect(orderedA).toContain("blob:b1=");
    expect(orderedA).toContain("doc:d1=");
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

  test("surfaces background sync lane storage-full errors, dismisses until cleared or new lane fails, and resets on account switch", () => {
    const onOpenStorage = mock(() => undefined);
    const key1 = selectStorageFullLaneKey(
      makeSyncStatus({
        lastLaneErrors: { "doc:d1": "storage full: SQLITE_FULL" },
      }),
    );
    const view = render(
      <StorageFullPaneBannerView
        logVisible={false}
        onDismissLog={() => undefined}
        onOpenStorage={onOpenStorage}
        syncStorageFullKey={key1}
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

    // Same failing lane stays dismissed on re-render.
    view.rerender(
      <StorageFullPaneBannerView
        logVisible={false}
        onDismissLog={() => undefined}
        onOpenStorage={onOpenStorage}
        syncStorageFullKey={key1}
        userId="user-1"
      />,
    );
    expect(view.queryByRole("alert")).toBeNull();

    // Clearing the lane failure and hitting storage-full again re-surfaces it.
    view.rerender(
      <StorageFullPaneBannerView
        logVisible={false}
        onDismissLog={() => undefined}
        onOpenStorage={onOpenStorage}
        syncStorageFullKey={null}
        userId="user-1"
      />,
    );
    view.rerender(
      <StorageFullPaneBannerView
        logVisible={false}
        onDismissLog={() => undefined}
        onOpenStorage={onOpenStorage}
        syncStorageFullKey={key1}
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
        syncStorageFullKey={key1}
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
        syncStorageFullKey={null}
        userId="user-1"
      />,
    );
    const wrapper = view.container.querySelector(
      ".security-incident-pane-banner",
    );
    expect(wrapper?.hasAttribute("hidden")).toBe(true);
  });
});
