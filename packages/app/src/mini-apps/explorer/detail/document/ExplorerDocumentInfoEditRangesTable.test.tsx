import { afterEach, beforeEach, expect, test } from "bun:test";
import { cleanup, render, within } from "@testing-library/react";
import { createElement } from "react";
import {
  getFoldedSecondaryTexts,
  mockPhoneRoutedLayout,
} from "../../../../../test/helpers/compactTableFold";
import { EXPLORER_LABELS } from "../../labels";
import { compactId } from "../compactId";
import {
  EditRangesTable,
  getEditRangeDetail,
} from "./ExplorerDocumentInfoEditRangesTable";
import { verifiedAttributionSpan } from "./ExplorerDocumentInfoSections.testFixtures";

type EditRangesTableProps = Parameters<typeof EditRangesTable>[0];

let restoreLayout: () => void = () => undefined;

beforeEach(() => {
  restoreLayout = mockPhoneRoutedLayout();
});

afterEach(() => {
  cleanup();
  restoreLayout();
});

function renderEditRanges(
  items: EditRangesTableProps["items"],
  attributionUserLabelResolver: EditRangesTableProps["attributionUserLabelResolver"],
) {
  const view = render(
    createElement(EditRangesTable, {
      attributionUserLabelResolver,
      getRowDetailOpeners: () => ({
        focusOnReturn: false,
        openFromControl: () => undefined,
        openFromRow: () => undefined,
      }),
      items,
    }),
  );
  return view.getByRole("table", {
    name: EXPLORER_LABELS.documentInfoEditRangesHeading,
  });
}

/** The secondary line of one folded range, field by field. */
function foldedEditRange(
  peerId: string,
  range: string,
  ops: number,
  updateId: string,
  authority: string,
) {
  return [
    `${EXPLORER_LABELS.documentInfoEditRangePeerColumn}: ${compactId(peerId)}`,
    `${EXPLORER_LABELS.documentInfoEditRangeRangeColumn}: ${range}`,
    `${EXPLORER_LABELS.documentInfoEditRangeOpsColumn}: ${ops}`,
    `${EXPLORER_LABELS.documentInfoEditRangeUploadColumn}: ${compactId(updateId)}`,
    `${EXPLORER_LABELS.documentInfoEditRangeAuthorityColumn}: ${authority}`,
  ];
}

test("folded edit ranges keep the writer over peer, range, ops, upload, and authority", () => {
  const table = renderEditRanges(
    [
      {
        ...verifiedAttributionSpan,
        endCounter: 5,
        startCounter: 2,
        updateId: "update-aaaa",
      },
    ],
    (userId) => (userId === "writer-1" ? "Countess" : null),
  );

  expect(table.querySelectorAll("thead th")).toHaveLength(1);
  expect(within(table).getByText("Countess")).toBeTruthy();
  expect(getFoldedSecondaryTexts(table)).toEqual([
    foldedEditRange(
      "peer-1",
      "2–5",
      3,
      "update-aaaa",
      EXPLORER_LABELS.documentInfoEditRangeAuthorityDirect,
    ),
  ]);
});

test("authored and relayed spans display cryptographic author, authority labels, and own-device labels", () => {
  const resolveLabel = (userId: string | null | undefined) =>
    userId === "user-alice" ? "Alice" : userId === "user-bob" ? "Bob" : null;
  const authoredItem = {
    ...verifiedAttributionSpan,
    authorDeviceId: "device:11111111-1111-4111-8111-111111111111:aa",
    authorDeviceLabel: "MacBook Pro",
    authorKeyFingerprint: "fp-alice",
    authorUserId: "user-alice",
    authorityKind: "authored" as const,
    endCounter: 4,
    peerId: "peer-alice",
    updateId: "update-auth",
    writerDeviceId: "device:11111111-1111-4111-8111-111111111111:aa",
    writerDeviceLabel: "MacBook Pro",
    writerKeyFingerprint: "fp-alice",
    writerUserId: "user-alice",
  };
  const relayedItem = {
    ...authoredItem,
    authorityKind: "relayed" as const,
    endCounter: 8,
    receiveOrder: 2,
    serverCreatedAt: "2030-01-01T10:05:00.000Z",
    signedAt: "2030-01-01T10:04:59.000Z",
    startCounter: 4,
    updateId: "update-relay",
    writerDeviceId: "device:22222222-2222-4222-8222-222222222222:bb",
    writerDeviceLabel: "iPhone 16",
    writerKeyFingerprint: "fp-bob",
    writerUserId: "user-bob",
  };
  const table = renderEditRanges([authoredItem, relayedItem], resolveLabel);

  // Authored row credits Alice; relayed row credits verified WriteHeader uploader Bob
  // in the table while exposing the PeerClaim holder (Alice) in row details.
  expect(within(table).getByText("Alice")).toBeTruthy();
  expect(within(table).getByText("Bob")).toBeTruthy();
  expect(getFoldedSecondaryTexts(table)).toEqual([
    foldedEditRange(
      "peer-alice",
      "0–4",
      4,
      "update-auth",
      EXPLORER_LABELS.documentInfoEditRangeAuthorityAuthored,
    ),
    foldedEditRange(
      "peer-alice",
      "4–8",
      4,
      "update-relay",
      EXPLORER_LABELS.documentInfoEditRangeAuthorityRelayed,
    ),
  ]);

  const relayedDetail = getEditRangeDetail(relayedItem, resolveLabel);
  expect(relayedDetail.fields).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        label: EXPLORER_LABELS.infoRowDetailAuthorRow,
        value: "Alice",
      }),
      expect.objectContaining({
        label: EXPLORER_LABELS.infoRowDetailAuthorDeviceRow,
        value: "MacBook Pro",
      }),
      expect.objectContaining({
        label: EXPLORER_LABELS.documentInfoEditRangeWriterColumn,
        value: "Bob",
      }),
      expect.objectContaining({
        label: EXPLORER_LABELS.infoRowDetailWriterDeviceRow,
        value: "iPhone 16",
      }),
    ]),
  );
});
