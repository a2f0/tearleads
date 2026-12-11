import { expect, test } from "bun:test";
import {
  INITIAL_DOCUMENT_FIND_STATE,
  transitionDocumentFind,
} from "./documentFindMachine";

test("opens from closed, remembers query across close, and replaces with initialQuery", () => {
  const opened = transitionDocumentFind(INITIAL_DOCUMENT_FIND_STATE, {
    matchCount: 3,
    type: "opened",
  });
  expect(opened).toEqual({
    activeIndex: 0,
    focusRevision: 1,
    matchCase: false,
    matchCount: 3,
    pending: false,
    query: "",
    scrollRevision: 1,
    status: "open",
    truncated: false,
  });

  const queried = transitionDocumentFind(opened, {
    matchCount: 2,
    query: "alpha",
    type: "query-changed",
  });
  expect(queried).toMatchObject({
    activeIndex: 0,
    matchCount: 2,
    query: "alpha",
    status: "open",
  });

  const closed = transitionDocumentFind(queried, { type: "closed" });
  expect(closed).toEqual({
    lastQuery: "alpha",
    matchCase: false,
    status: "closed",
  });

  const reopened = transitionDocumentFind(closed, {
    matchCount: 2,
    type: "opened",
  });
  expect(reopened).toMatchObject({
    activeIndex: 0,
    focusRevision: 1,
    query: "alpha",
    status: "open",
  });

  const reopenedWithSelection = transitionDocumentFind(reopened, {
    initialQuery: "beta",
    matchCount: 1,
    type: "opened",
  });
  expect(reopenedWithSelection).toMatchObject({
    activeIndex: 0,
    focusRevision: 2,
    matchCount: 1,
    query: "beta",
    status: "open",
  });
});

test("an open from typing into the Find input is no request to focus it", () => {
  const typed = transitionDocumentFind(INITIAL_DOCUMENT_FIND_STATE, {
    focus: false,
    initialQuery: "a",
    matchCount: 4,
    type: "opened",
  });
  expect(typed).toMatchObject({ focusRevision: 0, query: "a", status: "open" });

  // A later open from a shortcut still focuses and selects the query.
  const refocused = transitionDocumentFind(typed, { type: "opened" });
  expect(refocused).toMatchObject({ focusRevision: 1, query: "a" });
});

test("wraps next and previous match navigation modularly", () => {
  let state = transitionDocumentFind(INITIAL_DOCUMENT_FIND_STATE, {
    initialQuery: "match",
    matchCount: 3,
    type: "opened",
  });
  expect(state.status === "open" && state.activeIndex).toBe(0);

  state = transitionDocumentFind(state, { type: "next-requested" });
  expect(state.status === "open" && state.activeIndex).toBe(1);

  state = transitionDocumentFind(state, { type: "next-requested" });
  expect(state.status === "open" && state.activeIndex).toBe(2);

  state = transitionDocumentFind(state, { type: "next-requested" });
  expect(state.status === "open" && state.activeIndex).toBe(0);

  state = transitionDocumentFind(state, { type: "previous-requested" });
  expect(state.status === "open" && state.activeIndex).toBe(2);
});

test("enforces zero-match invariants and ignores invalid closed events", () => {
  expect(
    transitionDocumentFind(INITIAL_DOCUMENT_FIND_STATE, {
      query: "ignored",
      type: "query-changed",
    }),
  ).toBe(INITIAL_DOCUMENT_FIND_STATE);
  expect(
    transitionDocumentFind(INITIAL_DOCUMENT_FIND_STATE, {
      type: "next-requested",
    }),
  ).toBe(INITIAL_DOCUMENT_FIND_STATE);
  expect(
    transitionDocumentFind(INITIAL_DOCUMENT_FIND_STATE, {
      matchCount: 5,
      type: "matches-synced",
    }),
  ).toBe(INITIAL_DOCUMENT_FIND_STATE);

  const openZero = transitionDocumentFind(INITIAL_DOCUMENT_FIND_STATE, {
    initialQuery: "missing",
    matchCount: 0,
    truncated: true,
    type: "opened",
  });
  expect(openZero).toMatchObject({
    activeIndex: -1,
    matchCount: 0,
    status: "open",
    truncated: false,
  });
  expect(transitionDocumentFind(openZero, { type: "next-requested" })).toBe(
    openZero,
  );
  expect(transitionDocumentFind(openZero, { type: "previous-requested" })).toBe(
    openZero,
  );
});

test("syncs external match updates and clamps active index without spurious scroll", () => {
  const open = transitionDocumentFind(INITIAL_DOCUMENT_FIND_STATE, {
    activeIndex: 4,
    initialQuery: "term",
    matchCount: 5,
    type: "opened",
  });
  const initialScroll = open.status === "open" ? open.scrollRevision : -1;

  const shrunk = transitionDocumentFind(open, {
    matchCount: 2,
    type: "matches-synced",
  });
  expect(shrunk).toMatchObject({
    activeIndex: 1,
    matchCount: 2,
    scrollRevision: initialScroll,
    status: "open",
  });

  const unchanged = transitionDocumentFind(shrunk, {
    activeIndex: 1,
    matchCount: 2,
    type: "matches-synced",
  });
  expect(unchanged).toBe(shrunk);

  const switched = transitionDocumentFind(shrunk, {
    type: "document-switched",
  });
  expect(switched).toEqual({
    lastQuery: "term",
    matchCase: false,
    status: "closed",
  });
});

test("toggles matchCase and preserves it across close", () => {
  const open = transitionDocumentFind(INITIAL_DOCUMENT_FIND_STATE, {
    initialQuery: "Alpha",
    matchCount: 4,
    type: "opened",
  });
  const cased = transitionDocumentFind(open, {
    matchCount: 1,
    type: "match-case-toggled",
  });
  expect(cased).toMatchObject({
    activeIndex: 0,
    matchCase: true,
    matchCount: 1,
    status: "open",
  });
  const closed = transitionDocumentFind(cased, { type: "closed" });
  expect(closed).toEqual({
    lastQuery: "Alpha",
    matchCase: true,
    status: "closed",
  });
});

test("tracks pending state only for non-empty open queries and clears on sync", () => {
  const emptyPending = transitionDocumentFind(INITIAL_DOCUMENT_FIND_STATE, {
    initialQuery: "",
    pending: true,
    type: "opened",
  });
  expect(emptyPending).toMatchObject({ pending: false, status: "open" });

  const searching = transitionDocumentFind(emptyPending, {
    pending: true,
    query: "pdf",
    type: "query-changed",
  });
  expect(searching).toMatchObject({ pending: true, query: "pdf" });

  // Reopening while already open without overriding pending keeps it pending.
  const refocused = transitionDocumentFind(searching, { type: "opened" });
  expect(refocused).toMatchObject({
    focusRevision: 2,
    pending: true,
    query: "pdf",
  });

  const settled = transitionDocumentFind(refocused, {
    activeIndex: 0,
    matchCount: 2,
    pending: false,
    type: "matches-synced",
  });
  expect(settled).toMatchObject({ matchCount: 2, pending: false });

  const toggled = transitionDocumentFind(settled, {
    pending: true,
    type: "match-case-toggled",
  });
  expect(toggled).toMatchObject({ matchCase: true, pending: true });
});
