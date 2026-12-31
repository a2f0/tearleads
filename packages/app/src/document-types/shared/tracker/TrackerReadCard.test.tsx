import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  provenWriter,
  rowWritersByPeer,
  UNKNOWN_WRITER,
  UNPROVEN_WRITER,
} from "../../../../test/helpers/rowWriters";
import type { RowWriterResolver } from "../../../stores/documents/useDocumentRowWriters";
import { DocumentRowPlace } from "../DocumentRowPlace";
import { TrackerReadCard } from "./TrackerReadCard";

afterEach(cleanup);

const ENTRY = {
  createdAt: "2026-07-16T08:00:00.000Z",
  createdBy: "user-bob",
  createdByPeer: "7",
  fieldEditors: {},
  id: "e1",
  updatedAt: "2026-07-16T08:30:00.000Z",
  updatedBy: "user-bob",
  updatedByPeer: "9",
};

/** What user-alice reads about ENTRY: on the card, then in its details. */
function shownWriters(resolveRowWriter?: RowWriterResolver) {
  render(
    <TrackerReadCard
      actionsAriaLabel="Entry 1 actions"
      cells={[]}
      currentAuthorId="user-alice"
      detailFields={[]}
      detailLabel="Attribution"
      detailTitle="Entry 1"
      directAriaLabel="Entry 1 attribution"
      index={0}
      resolveRowWriter={resolveRowWriter}
      row={ENTRY}
    />,
    { wrapper: DocumentRowPlace },
  );
  fireEvent.click(screen.getByRole("button", { name: "Entry 1 attribution" }));
  return screen.getAllByText(/2026-07-16/u).map((line) => line.textContent);
}

test.each([
  { says: " by user-eve", writer: provenWriter("user-eve") },
  { says: "", writer: UNKNOWN_WRITER },
  { says: ", writer not verified", writer: UNPROVEN_WRITER },
])(
  "a card never repeats the name that its entry carries: %o",
  ({ says, writer }) => {
    expect(shownWriters(() => writer)).toEqual([
      `Updated 2026-07-16 08:30${says}`,
      `2026-07-16 08:00${says}`,
      `2026-07-16 08:30${says}`,
    ]);
    expect(screen.queryByText(/user-bob/u)).toBeNull();
  },
);

test("a card without a resolver shows only the times", () => {
  expect(shownWriters()).toEqual([
    "Updated 2026-07-16 08:30",
    "2026-07-16 08:00",
    "2026-07-16 08:30",
  ]);
});

test("a card names the signed writers instead of the one in the entry", () => {
  expect(
    shownWriters(rowWritersByPeer({ "7": "user-alice", "9": "user-eve" })),
  ).toEqual([
    "Updated 2026-07-16 08:30 by user-eve",
    "2026-07-16 08:00 by you",
    "2026-07-16 08:30 by user-eve",
  ]);
});
