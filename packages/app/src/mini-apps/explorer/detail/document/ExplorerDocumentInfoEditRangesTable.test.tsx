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

let restoreLayout: () => void = () => undefined;

beforeEach(() => {
  restoreLayout = mockPhoneRoutedLayout();
});

afterEach(() => {
  cleanup();
  restoreLayout();
});

test("folded edit ranges keep the writer over peer, range, ops, upload, and authority", () => {
  const view = render(
    createElement(EditRangesTable, {
      attributionUserLabelResolver: (userId) =>
        userId === "writer-1" ? "Countess" : null,
      getRowDetailOpeners: () => ({
        focusOnReturn: false,
        openFromControl: () => undefined,
        openFromRow: () => undefined,
      }),
      items: [
        {
          authorityKind: "direct",
          endCounter: 5,
          peerId: "peer-1",
          receiveOrder: 1,
          serverCreatedAt: "2030-01-01T10:00:00.000Z",
          signedAt: "2030-01-01T09:59:59.000Z",
          startCounter: 2,
          transparencyLeafIndex: null,
          transparencyLogId: null,
          transparencyTreeSize: null,
          updateId: "update-aaaa",
          writerDeviceId: "device-1",
          writerKeyFingerprint: "fingerprint-1",
          writerUserId: "writer-1",
        },
      ],
    }),
  );
  const table = view.getByRole("table", {
    name: EXPLORER_LABELS.documentInfoEditRangesHeading,
  });

  expect(table.querySelectorAll("thead th")).toHaveLength(1);
  expect(within(table).getByText("Countess")).toBeTruthy();
  expect(getFoldedSecondaryTexts(table)).toEqual([
    [
      `${EXPLORER_LABELS.documentInfoEditRangePeerColumn}: ${compactId("peer-1")}`,
      `${EXPLORER_LABELS.documentInfoEditRangeRangeColumn}: 2–5`,
      `${EXPLORER_LABELS.documentInfoEditRangeOpsColumn}: 3`,
      `${EXPLORER_LABELS.documentInfoEditRangeUploadColumn}: ${compactId("update-aaaa")}`,
      `${EXPLORER_LABELS.documentInfoEditRangeAuthorityColumn}: ${EXPLORER_LABELS.documentInfoEditRangeAuthorityDirect}`,
    ],
  ]);
});

test("authored and relayed spans display cryptographic author, authority labels, and own-device labels", () => {
  const resolveLabel = (userId: string | null | undefined) =>
    userId === "user-alice" ? "Alice" : userId === "user-bob" ? "Bob" : null;
  const relayedItem = {
    authorDeviceId: "device:11111111-1111-4111-8111-111111111111:aa",
    authorDeviceLabel: "MacBook Pro",
    authorKeyFingerprint: "fp-alice",
    authorUserId: "user-alice",
    authorityKind: "relayed" as const,
    endCounter: 8,
    peerId: "peer-alice",
    receiveOrder: 2,
    serverCreatedAt: "2030-01-01T10:05:00.000Z",
    signedAt: "2030-01-01T10:04:59.000Z",
    startCounter: 4,
    transparencyLeafIndex: null,
    transparencyLogId: null,
    transparencyTreeSize: null,
    updateId: "update-relay",
    writerDeviceId: "device:22222222-2222-4222-8222-222222222222:bb",
    writerDeviceLabel: "iPhone 16",
    writerKeyFingerprint: "fp-bob",
    writerUserId: "user-bob",
  };
  const view = render(
    createElement(EditRangesTable, {
      attributionUserLabelResolver: resolveLabel,
      getRowDetailOpeners: () => ({
        focusOnReturn: false,
        openFromControl: () => undefined,
        openFromRow: () => undefined,
      }),
      items: [
        {
          authorDeviceId: "device:11111111-1111-4111-8111-111111111111:aa",
          authorDeviceLabel: "MacBook Pro",
          authorKeyFingerprint: "fp-alice",
          authorUserId: "user-alice",
          authorityKind: "authored",
          endCounter: 4,
          peerId: "peer-alice",
          receiveOrder: 1,
          serverCreatedAt: "2030-01-01T10:00:00.000Z",
          signedAt: "2030-01-01T09:59:59.000Z",
          startCounter: 0,
          transparencyLeafIndex: null,
          transparencyLogId: null,
          transparencyTreeSize: null,
          updateId: "update-auth",
          writerDeviceId: "device:11111111-1111-4111-8111-111111111111:aa",
          writerDeviceLabel: "MacBook Pro",
          writerKeyFingerprint: "fp-alice",
          writerUserId: "user-alice",
        },
        relayedItem,
      ],
    }),
  );
  const table = view.getByRole("table", {
    name: EXPLORER_LABELS.documentInfoEditRangesHeading,
  });

  // Authored row credits Alice; relayed row credits verified WriteHeader uploader Bob
  // in the table while exposing the PeerClaim holder (Alice) in row details.
  expect(within(table).getByText("Alice")).toBeTruthy();
  expect(within(table).getByText("Bob")).toBeTruthy();
  expect(getFoldedSecondaryTexts(table)).toEqual([
    [
      `${EXPLORER_LABELS.documentInfoEditRangePeerColumn}: ${compactId("peer-alice")}`,
      `${EXPLORER_LABELS.documentInfoEditRangeRangeColumn}: 0–4`,
      `${EXPLORER_LABELS.documentInfoEditRangeOpsColumn}: 4`,
      `${EXPLORER_LABELS.documentInfoEditRangeUploadColumn}: ${compactId("update-auth")}`,
      `${EXPLORER_LABELS.documentInfoEditRangeAuthorityColumn}: ${EXPLORER_LABELS.documentInfoEditRangeAuthorityAuthored}`,
    ],
    [
      `${EXPLORER_LABELS.documentInfoEditRangePeerColumn}: ${compactId("peer-alice")}`,
      `${EXPLORER_LABELS.documentInfoEditRangeRangeColumn}: 4–8`,
      `${EXPLORER_LABELS.documentInfoEditRangeOpsColumn}: 4`,
      `${EXPLORER_LABELS.documentInfoEditRangeUploadColumn}: ${compactId("update-relay")}`,
      `${EXPLORER_LABELS.documentInfoEditRangeAuthorityColumn}: ${EXPLORER_LABELS.documentInfoEditRangeAuthorityRelayed}`,
    ],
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
