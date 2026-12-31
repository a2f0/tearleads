import { expect, test } from "bun:test";
import {
  type FileDocumentDetailsDrawerEvent,
  type FileDocumentDetailsDrawerState,
  initialFileDocumentDetailsDrawerState,
  transitionFileDocumentDetailsDrawer,
} from "./fileDocumentDetailsDrawerMachine";

const COLLAPSED = initialFileDocumentDetailsDrawerState(false);
const MANUAL: FileDocumentDetailsDrawerState = {
  openedForEdit: false,
  status: "expanded",
};
const FOR_EDIT = initialFileDocumentDetailsDrawerState(true);

type Case = readonly [
  label: string,
  start: FileDocumentDetailsDrawerState,
  event: FileDocumentDetailsDrawerEvent["type"],
  expected: FileDocumentDetailsDrawerState,
  sameRef: boolean,
];

const CASES: ReadonlyArray<Case> = [
  ["collapsed + toggled expands manually", COLLAPSED, "toggled", MANUAL, false],
  [
    "manually expanded + toggled collapses",
    MANUAL,
    "toggled",
    COLLAPSED,
    false,
  ],
  ["edit-expanded + toggled collapses", FOR_EDIT, "toggled", COLLAPSED, false],
  [
    "collapsed + editing-started expands for edit",
    COLLAPSED,
    "editing-started",
    FOR_EDIT,
    false,
  ],
  [
    "manually expanded + editing-started preserves manual state",
    MANUAL,
    "editing-started",
    MANUAL,
    true,
  ],
  [
    "edit-expanded + editing-ended collapses back",
    FOR_EDIT,
    "editing-ended",
    COLLAPSED,
    false,
  ],
  [
    "manually expanded + editing-ended stays expanded",
    MANUAL,
    "editing-ended",
    MANUAL,
    true,
  ],
  [
    "collapsed + editing-ended is a no-op",
    COLLAPSED,
    "editing-ended",
    COLLAPSED,
    true,
  ],
  [
    "manually expanded + document-switched collapses",
    MANUAL,
    "document-switched",
    COLLAPSED,
    false,
  ],
  [
    "edit-expanded + document-switched collapses",
    FOR_EDIT,
    "document-switched",
    COLLAPSED,
    false,
  ],
  [
    "collapsed + document-switched is a no-op",
    COLLAPSED,
    "document-switched",
    COLLAPSED,
    true,
  ],
];

test.each(CASES)("%s", (_label, start, type, expected, sameRef) => {
  const next = transitionFileDocumentDetailsDrawer(start, { type });
  expect(next).toEqual(expected);
  if (sameRef) expect(next).toBe(start);
});
