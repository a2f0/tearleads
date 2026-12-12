import { expect, test } from "bun:test";
import { createDocument } from "@tearleads/loro";
import { addDocumentAttachments } from "./documentContent";
import {
  createDocumentProjectorRegistry,
  initializeStoredDocumentKind,
  readStoredDocumentState,
} from "./documentKinds";

test("a projector sees the document's attachments and names its avatar slot", async () => {
  const seen: string[][] = [];
  const registry = createDocumentProjectorRegistry([
    {
      kind: "badge",
      label: "badge",
      readsAttachments: true,
      project({ attachments }) {
        const slots = (attachments ?? []).map(
          (attachment) => attachment.slotId,
        );
        seen.push(slots);
        return {
          avatarSlotId: slots[0] ?? null,
          fieldValidationIssues: [],
          structuredFields: {},
          title: "Badge",
        };
      },
      untitledTitle: "Untitled badge",
    },
  ]);
  const doc = await createDocument("avatar-projector");
  initializeStoredDocumentKind(doc, "badge", registry);
  expect(readStoredDocumentState(doc, registry).avatarSlotId).toBeNull();

  addDocumentAttachments(doc, [
    {
      byteLength: 3,
      contentSha256: "a".repeat(64),
      mimeType: "image/png",
      name: "face.png",
      slotId: "photo",
    },
  ]);
  expect(readStoredDocumentState(doc, registry).avatarSlotId).toBe("photo");
  expect(seen).toEqual([[], ["photo"]]);
});

test("a projector that does not read attachments is not given them", async () => {
  let given: unknown = "unset";
  const registry = createDocumentProjectorRegistry([
    {
      kind: "plain",
      project({ attachments }) {
        given = attachments;
        return {
          fieldValidationIssues: [],
          structuredFields: {},
          title: "Plain",
        };
      },
    },
  ]);
  const doc = await createDocument("plain-attachments");
  initializeStoredDocumentKind(doc, "plain", registry);
  addDocumentAttachments(doc, [
    {
      byteLength: 3,
      contentSha256: "a".repeat(64),
      mimeType: "image/png",
      name: "face.png",
      slotId: "photo",
    },
  ]);
  readStoredDocumentState(doc, registry);
  expect(given).toBeUndefined();
});

test("a kind whose projector records no avatars leaves the avatar unset", async () => {
  const doc = await createDocument("plain-avatar");
  expect(readStoredDocumentState(doc).avatarSlotId).toBeUndefined();
});
