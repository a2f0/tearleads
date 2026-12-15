import { expect, test } from "bun:test";
import { APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS } from "../document-projectors/appDocumentProjectors";
import { projectDocumentWithRust } from "../utils/rustDocumentProjector";

test("every gallery kind reads attachments and records its avatar", () => {
  const galleries = APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS.flatMap(
    (definition) =>
      definition.photos
        ? [[definition, definition.photos.slotId] as const]
        : [],
  );
  expect(galleries.map(([definition]) => definition.kind).sort()).toEqual([
    "appliance",
    "contact",
    "tool",
    "vehicle",
  ]);
  for (const [definition, gallery] of galleries) {
    const slot = `${gallery}:1`;
    const projected = projectDocumentWithRust({
      attachments: [
        {
          byteLength: 4096,
          contentSha256: "a".repeat(64),
          mimeType: "image/jpeg",
          name: "face.jpg",
          slotId: slot,
        },
      ],
      documentKind: definition.kind,
      rows: [],
      structuredFields: { avatarPhotoSlotId: slot },
      text: "",
    });
    expect([
      definition.kind,
      definition.readsAttachments,
      projected.avatarSlotId,
    ]).toEqual([definition.kind, true, slot]);
  }
});

test("a kind without a gallery records no avatar", () => {
  const projected = projectDocumentWithRust({
    attachments: [],
    documentKind: "note",
    rows: [],
    structuredFields: {},
    text: "",
  });
  expect(projected.avatarSlotId).toBeUndefined();
});
