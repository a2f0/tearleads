import { describe, expect, test } from "bun:test";
import {
  INITIAL_BANNER_CONFIRM_DIALOG_STATE,
  transitionBannerConfirmDialog,
} from "./bannerConfirmDialogMachine";

describe("bannerConfirmDialogMachine", () => {
  test("opens and closes confirm-place and cancel-move states", () => {
    const confirmOpen = transitionBannerConfirmDialog(
      INITIAL_BANNER_CONFIRM_DIALOG_STATE,
      {
        documentId: "doc-1",
        heldPath: "folder/shared//",
        type: "open-confirm-place",
      },
    );
    expect(confirmOpen).toEqual({
      documentId: "doc-1",
      heldPath: "folder/shared//",
      status: "confirm-place",
    });

    const cancelOpen = transitionBannerConfirmDialog(confirmOpen, {
      documentId: "doc-1",
      type: "open-cancel-move",
    });
    expect(cancelOpen).toEqual({
      documentId: "doc-1",
      status: "cancel-move",
    });

    expect(transitionBannerConfirmDialog(cancelOpen, { type: "close" })).toBe(
      INITIAL_BANNER_CONFIRM_DIALOG_STATE,
    );
  });

  test("reconcile closes confirm-place when heldPath, documentId, action availability, or controls change", () => {
    const opened = transitionBannerConfirmDialog(
      INITIAL_BANNER_CONFIRM_DIALOG_STATE,
      {
        documentId: "doc-1",
        heldPath: "folder/shared-a//",
        type: "open-confirm-place",
      },
    );

    const unchanged = transitionBannerConfirmDialog(opened, {
      canCancelMove: false,
      canConfirmHeldPlace: true,
      documentId: "doc-1",
      hasControls: true,
      heldPath: "folder/shared-a//",
      type: "reconcile",
    });
    expect(unchanged).toBe(opened);

    expect(
      transitionBannerConfirmDialog(opened, {
        canCancelMove: false,
        canConfirmHeldPlace: true,
        documentId: "doc-1",
        hasControls: true,
        heldPath: "folder/shared-b//",
        type: "reconcile",
      }),
    ).toBe(INITIAL_BANNER_CONFIRM_DIALOG_STATE);

    expect(
      transitionBannerConfirmDialog(opened, {
        canCancelMove: false,
        canConfirmHeldPlace: true,
        documentId: "doc-2",
        hasControls: true,
        heldPath: "folder/shared-a//",
        type: "reconcile",
      }),
    ).toBe(INITIAL_BANNER_CONFIRM_DIALOG_STATE);

    expect(
      transitionBannerConfirmDialog(opened, {
        canCancelMove: false,
        canConfirmHeldPlace: false,
        documentId: "doc-1",
        hasControls: true,
        heldPath: "folder/shared-a//",
        type: "reconcile",
      }),
    ).toBe(INITIAL_BANNER_CONFIRM_DIALOG_STATE);

    expect(
      transitionBannerConfirmDialog(opened, {
        canCancelMove: false,
        canConfirmHeldPlace: true,
        documentId: "doc-1",
        hasControls: false,
        heldPath: "folder/shared-a//",
        type: "reconcile",
      }),
    ).toBe(INITIAL_BANNER_CONFIRM_DIALOG_STATE);
  });

  test("reconcile closes cancel-move when documentId changes or cancel-move becomes unavailable", () => {
    const opened = transitionBannerConfirmDialog(
      INITIAL_BANNER_CONFIRM_DIALOG_STATE,
      {
        documentId: "doc-1",
        type: "open-cancel-move",
      },
    );

    expect(
      transitionBannerConfirmDialog(opened, {
        canCancelMove: true,
        canConfirmHeldPlace: false,
        documentId: "doc-1",
        hasControls: true,
        heldPath: null,
        type: "reconcile",
      }),
    ).toBe(opened);

    expect(
      transitionBannerConfirmDialog(opened, {
        canCancelMove: true,
        canConfirmHeldPlace: false,
        documentId: "doc-2",
        hasControls: true,
        heldPath: null,
        type: "reconcile",
      }),
    ).toBe(INITIAL_BANNER_CONFIRM_DIALOG_STATE);

    expect(
      transitionBannerConfirmDialog(opened, {
        canCancelMove: false,
        canConfirmHeldPlace: false,
        documentId: "doc-1",
        hasControls: true,
        heldPath: null,
        type: "reconcile",
      }),
    ).toBe(INITIAL_BANNER_CONFIRM_DIALOG_STATE);
  });
});
