import { expect, test } from "bun:test";
import {
  INITIAL_NOTE_ATTACHMENTS_DRAWER_STATE,
  type NoteAttachmentsDrawerEvent,
  type NoteAttachmentsDrawerState,
  transitionNoteAttachmentsDrawer,
} from "./noteAttachmentsDrawerMachine";

const COLLAPSED = INITIAL_NOTE_ATTACHMENTS_DRAWER_STATE;
const EXPANDED: NoteAttachmentsDrawerState = { status: "expanded" };

const toggle = (hasAttachments: boolean): NoteAttachmentsDrawerEvent => ({
  hasAttachments,
  type: "toggled",
});

test.each<
  [
    label: string,
    start: NoteAttachmentsDrawerState,
    event: NoteAttachmentsDrawerEvent,
    expected: NoteAttachmentsDrawerState["status"],
  ]
>([
  ["toggle expands with attachments", COLLAPSED, toggle(true), "expanded"],
  ["toggle collapses", EXPANDED, toggle(true), "collapsed"],
  ["an addition expands", COLLAPSED, { type: "attachments-added" }, "expanded"],
  [
    "clearing collapses",
    EXPANDED,
    { type: "attachments-cleared" },
    "collapsed",
  ],
  ["a switch collapses", EXPANDED, { type: "document-switched" }, "collapsed"],
])("%s", (_label, start, event, expected) => {
  expect(transitionNoteAttachmentsDrawer(start, event).status).toBe(expected);
});

test.each<
  [
    label: string,
    state: NoteAttachmentsDrawerState,
    event: NoteAttachmentsDrawerEvent,
  ]
>([
  ["a toggle while empty", COLLAPSED, toggle(false)],
  ["an addition while expanded", EXPANDED, { type: "attachments-added" }],
  ["clearing while collapsed", COLLAPSED, { type: "attachments-cleared" }],
  ["a switch while collapsed", COLLAPSED, { type: "document-switched" }],
])("%s changes nothing", (_label, state, event) => {
  expect(transitionNoteAttachmentsDrawer(state, event)).toBe(state);
});
