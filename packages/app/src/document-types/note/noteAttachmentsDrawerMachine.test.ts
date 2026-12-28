import { expect, test } from "bun:test";
import {
  INITIAL_NOTE_ATTACHMENTS_DRAWER_STATE,
  transitionNoteAttachmentsDrawer,
} from "./noteAttachmentsDrawerMachine";

test("starts collapsed and ignores expand toggle when empty", () => {
  expect(INITIAL_NOTE_ATTACHMENTS_DRAWER_STATE).toEqual({
    status: "collapsed",
  });
  expect(
    transitionNoteAttachmentsDrawer(INITIAL_NOTE_ATTACHMENTS_DRAWER_STATE, {
      hasAttachments: false,
      type: "toggled",
    }),
  ).toBe(INITIAL_NOTE_ATTACHMENTS_DRAWER_STATE);
});

test("toggles between collapsed and expanded when attachments exist", () => {
  const expanded = transitionNoteAttachmentsDrawer(
    INITIAL_NOTE_ATTACHMENTS_DRAWER_STATE,
    { hasAttachments: true, type: "toggled" },
  );
  expect(expanded).toEqual({ status: "expanded" });

  const collapsed = transitionNoteAttachmentsDrawer(expanded, {
    hasAttachments: true,
    type: "toggled",
  });
  expect(collapsed).toEqual({ status: "collapsed" });
});

test("expands on attachments-added and collapses on clear or document switch", () => {
  const expanded = transitionNoteAttachmentsDrawer(
    INITIAL_NOTE_ATTACHMENTS_DRAWER_STATE,
    { type: "attachments-added" },
  );
  expect(expanded).toEqual({ status: "expanded" });
  expect(
    transitionNoteAttachmentsDrawer(expanded, { type: "attachments-added" }),
  ).toBe(expanded);

  const cleared = transitionNoteAttachmentsDrawer(expanded, {
    type: "attachments-cleared",
  });
  expect(cleared).toEqual({ status: "collapsed" });
  expect(
    transitionNoteAttachmentsDrawer(cleared, { type: "attachments-cleared" }),
  ).toBe(cleared);

  const switched = transitionNoteAttachmentsDrawer(expanded, {
    type: "document-switched",
  });
  expect(switched).toEqual({ status: "collapsed" });
  expect(
    transitionNoteAttachmentsDrawer(switched, { type: "document-switched" }),
  ).toBe(switched);
});
