import { expect, test } from "bun:test";
import {
  INITIAL_NOTE_ATTACHMENTS_DRAWER_STATE,
  type NoteAttachmentsDrawerEvent,
  type NoteAttachmentsDrawerState,
  transitionNoteAttachmentsDrawer,
} from "./noteAttachmentsDrawerMachine";

const COLLAPSED = INITIAL_NOTE_ATTACHMENTS_DRAWER_STATE;
const EXPANDED: NoteAttachmentsDrawerState = { status: "expanded" };

const CASES: ReadonlyArray<{
  readonly event: NoteAttachmentsDrawerEvent;
  readonly expected: NoteAttachmentsDrawerState["status"];
  readonly label: string;
  readonly sameRef: boolean;
  readonly start: NoteAttachmentsDrawerState;
}> = [
  {
    event: { hasAttachments: false, type: "toggled" },
    expected: "collapsed",
    label: "collapsed + toggle while empty stays collapsed",
    sameRef: true,
    start: COLLAPSED,
  },
  {
    event: { hasAttachments: true, type: "toggled" },
    expected: "expanded",
    label: "collapsed + toggle with attachments expands",
    sameRef: false,
    start: COLLAPSED,
  },
  {
    event: { hasAttachments: true, type: "toggled" },
    expected: "collapsed",
    label: "expanded + toggle collapses",
    sameRef: false,
    start: EXPANDED,
  },
  {
    event: { type: "attachments-added" },
    expected: "expanded",
    label: "collapsed + attachments-added expands",
    sameRef: false,
    start: COLLAPSED,
  },
  {
    event: { type: "attachments-added" },
    expected: "expanded",
    label: "expanded + attachments-added is a no-op",
    sameRef: true,
    start: EXPANDED,
  },
  {
    event: { type: "attachments-cleared" },
    expected: "collapsed",
    label: "expanded + attachments-cleared collapses",
    sameRef: false,
    start: EXPANDED,
  },
  {
    event: { type: "attachments-cleared" },
    expected: "collapsed",
    label: "collapsed + attachments-cleared is a no-op",
    sameRef: true,
    start: COLLAPSED,
  },
  {
    event: { type: "document-switched" },
    expected: "collapsed",
    label: "expanded + document-switched collapses",
    sameRef: false,
    start: EXPANDED,
  },
  {
    event: { type: "document-switched" },
    expected: "collapsed",
    label: "collapsed + document-switched is a no-op",
    sameRef: true,
    start: COLLAPSED,
  },
];

test.each(CASES)("$label", ({ event, expected, sameRef, start }) => {
  const next = transitionNoteAttachmentsDrawer(start, event);
  expect(next.status).toBe(expected);
  if (sameRef) {
    expect(next).toBe(start);
  }
});
