import { expect, test } from "bun:test";
import {
  type FileDocumentDetailsDrawerEvent,
  type FileDocumentDetailsDrawerState,
  INITIAL_FILE_DOCUMENT_DETAILS_DRAWER_STATE,
  transitionFileDocumentDetailsDrawer,
} from "./fileDocumentDetailsDrawerMachine";

const COLLAPSED = INITIAL_FILE_DOCUMENT_DETAILS_DRAWER_STATE;
const EXPANDED_MANUAL: FileDocumentDetailsDrawerState = {
  openedForEdit: false,
  status: "expanded",
};
const EXPANDED_FOR_EDIT: FileDocumentDetailsDrawerState = {
  openedForEdit: true,
  status: "expanded",
};

const CASES: ReadonlyArray<{
  readonly event: FileDocumentDetailsDrawerEvent;
  readonly expected: FileDocumentDetailsDrawerState;
  readonly label: string;
  readonly sameRef: boolean;
  readonly start: FileDocumentDetailsDrawerState;
}> = [
  {
    event: { type: "toggled" },
    expected: EXPANDED_MANUAL,
    label: "collapsed + toggled expands manually",
    sameRef: false,
    start: COLLAPSED,
  },
  {
    event: { type: "toggled" },
    expected: COLLAPSED,
    label: "manually expanded + toggled collapses",
    sameRef: false,
    start: EXPANDED_MANUAL,
  },
  {
    event: { type: "toggled" },
    expected: COLLAPSED,
    label: "edit-expanded + toggled collapses",
    sameRef: false,
    start: EXPANDED_FOR_EDIT,
  },
  {
    event: { type: "editing-started" },
    expected: EXPANDED_FOR_EDIT,
    label: "collapsed + editing-started auto-expands for edit",
    sameRef: false,
    start: COLLAPSED,
  },
  {
    event: { type: "editing-started" },
    expected: EXPANDED_MANUAL,
    label: "manually expanded + editing-started preserves manual state",
    sameRef: true,
    start: EXPANDED_MANUAL,
  },
  {
    event: { type: "editing-ended" },
    expected: COLLAPSED,
    label: "edit-expanded + editing-ended collapses back",
    sameRef: false,
    start: EXPANDED_FOR_EDIT,
  },
  {
    event: { type: "editing-ended" },
    expected: EXPANDED_MANUAL,
    label: "manually expanded + editing-ended stays expanded",
    sameRef: true,
    start: EXPANDED_MANUAL,
  },
  {
    event: { type: "editing-ended" },
    expected: COLLAPSED,
    label: "collapsed + editing-ended is a no-op",
    sameRef: true,
    start: COLLAPSED,
  },
  {
    event: { type: "document-switched" },
    expected: COLLAPSED,
    label: "manually expanded + document-switched collapses",
    sameRef: false,
    start: EXPANDED_MANUAL,
  },
  {
    event: { type: "document-switched" },
    expected: COLLAPSED,
    label: "edit-expanded + document-switched collapses",
    sameRef: false,
    start: EXPANDED_FOR_EDIT,
  },
  {
    event: { type: "document-switched" },
    expected: COLLAPSED,
    label: "collapsed + document-switched is a no-op",
    sameRef: true,
    start: COLLAPSED,
  },
];

test.each(CASES)("$label", ({ event, expected, sameRef, start }) => {
  const next = transitionFileDocumentDetailsDrawer(start, event);
  expect(next).toEqual(expected);
  if (sameRef) {
    expect(next).toBe(start);
  }
});
