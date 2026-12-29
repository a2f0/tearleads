import { afterEach, expect, test } from "bun:test";
import type { DocumentInfo } from "@tearleads/client-sdk";
import { cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import {
  getExplorerAttributionUserLabel,
  getExplorerAttributionWriterLabel,
} from "./attributionDisplay";
import {
  ExplorerDocumentInfoBlameSection,
  ExplorerDocumentInfoFieldBlameSection,
} from "./document/ExplorerDocumentInfoGeneralSections";
import {
  createAttributionDetails,
  createDocumentInfo,
  createRemoteInfo,
} from "./document/ExplorerDocumentInfoSections.testFixtures";

afterEach(() => cleanup());

function createAttributionDocumentInfo(
  attributionOverrides: Partial<NonNullable<DocumentInfo["attribution"]>>,
): DocumentInfo {
  return createDocumentInfo({
    attachments: [],
    attribution: createAttributionDetails(attributionOverrides),
    remoteInfo: createRemoteInfo([]),
  });
}

test("attribution labels prefer roster display names and fall back to You for self", () => {
  const displayNames = new Map([["writer-1", "Countess"]]);

  expect(
    getExplorerAttributionUserLabel({
      currentUserId: "self-user",
      profileDisplayNamesByUserId: displayNames,
      userId: "writer-1",
    }),
  ).toBe("Countess");
  expect(
    getExplorerAttributionUserLabel({
      currentUserId: "self-user",
      profileDisplayNamesByUserId: new Map(),
      userId: "self-user",
    }),
  ).toBe("You");
  expect(
    getExplorerAttributionWriterLabel(
      {
        writerUserId: "peer-user",
        writerKeyFingerprint: "peer-fingerprint",
      },
      () => null,
    ),
  ).toBe("peer-fingerprint");
});

test("note blame renders roster display names in prose tooltips and legend", () => {
  const documentInfo = createAttributionDocumentInfo({
    blameRanges: [
      {
        startIndex: 0,
        endIndex: 2,
        text: "Hi",
        writerUserId: "writer-1",
        writerKeyFingerprint: "fingerprint-1",
        authorityKind: "direct",
      },
    ],
  });
  const view = render(
    createElement(ExplorerDocumentInfoBlameSection, {
      attributionUserLabelResolver: (userId) =>
        userId === "writer-1" ? "Countess" : null,
      documentInfo,
    }),
  );

  expect(view.getByText("Countess")).toBeTruthy();
  expect(view.getByText("Hi").getAttribute("title")).toBe(
    "Countess · writer-1 · fingerprint-1",
  );
});

test("field blame renders You for unresolved self and IDs for unresolved peers", () => {
  const documentInfo = createAttributionDocumentInfo({
    fieldBlame: [
      {
        fieldKey: "nickname",
        writerUserId: "self-user",
        writerKeyFingerprint: "self-fingerprint",
      },
      {
        fieldKey: "email",
        writerUserId: "peer-user",
        writerKeyFingerprint: "peer-fingerprint",
      },
    ],
  });
  const view = render(
    createElement(ExplorerDocumentInfoFieldBlameSection, {
      attributionUserLabelResolver: (userId) =>
        userId === "self-user" ? "You" : null,
      documentInfo,
    }),
  );

  expect(view.getByText("You")).toBeTruthy();
  expect(view.getByText("peer-fingerprint")).toBeTruthy();
  expect(view.getByTitle("You · self-user · self-fingerprint")).toBeTruthy();
  expect(view.getByTitle("peer-user · peer-fingerprint")).toBeTruthy();
});
