import { test } from "bun:test";
import { hash } from "../containerAccess/containerAccessVectors.testFixtures";
import type { KeyingCanonicalJson } from "../core/canonicalJsonTypes";
import { fieldProbeCases } from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import { normalizeAttachmentAccessEventBody } from "./attachmentAccessEvent";
import { normalizeDocumentAccessEventBody } from "./documentAccessBody";
import { normalizeDocumentPurgeAccessEventBody } from "./documentPurge";

const LINK = "normalizeDocumentAccessEventBody";
const ATTACHMENT = "normalizeAttachmentAccessEventBody";
const PURGE = "normalizeDocumentPurgeAccessEventBody";

type Value = Record<string, unknown>;

const target = (fields: Value = {}): Value => ({
  bindingId: "binding-1",
  documentId: "document-1",
  containerId: "container-first",
  containerManifestHash: hash("c1"),
  containerKeyEpochId: "key-epoch-1",
  containerKeyEpoch: 1,
  wrappedKey: "wrapped",
  wrappingMetadata: { suite: "test", nested: { b: [1, "two"], a: null } },
  ...fields,
});

const rewrap = (fields: Value = {}): Value => ({
  blobId: "blob-1",
  contentKeyEpoch: 2,
  targets: [target(), target({ containerId: "container-second" })],
  ...fields,
});

const link = {
  eventType: "document.link",
  blobRewraps: [rewrap()],
  containerId: "container-first",
  containerManifestHash: hash("a1"),
};
const unlink = { ...link, eventType: "document.unlink", blobRewraps: [] };
const bind = {
  eventType: "attachment.bind",
  bindingId: "binding-1",
  blobId: "blob-1",
  documentId: "document-1",
  slotId: "slot-1",
  expectedBindingId: null,
  documentManifestHash: hash("d1"),
};
const { expectedBindingId: _, ...detachFields } = bind;
const detach = { ...detachFields, eventType: "attachment.detach" };
const purge = {
  eventType: "document.purge",
  authorizingContainerManifestHashes: [hash("a2"), hash("a1")],
  containerId: "container-first",
  containerManifestHash: hash("a1"),
  documentManifestHash: hash("d1"),
};

/** The probes of `valid`'s fields, each handed to `op` inside `wrap`. */
function probes(
  op: string,
  what: string,
  valid: Value,
  wrap: (probed: unknown) => Value,
): KeyingVectorCase[] {
  return fieldProbeCases(op, "probed", valid).map(
    ({ name, args: { probed } }) => ({
      name: name.replace(`${op} with`, `${op} of ${what} with`),
      op,
      args: wrap(probed),
    }),
  );
}

const named = (
  op: string,
  argument: string,
  values: readonly (readonly [string, unknown])[],
): KeyingVectorCase[] =>
  values.map(([name, value]) => ({
    name: `${op} of ${name}`,
    op,
    args: { [argument]: value },
  }));

const VALUES: readonly (readonly [string, unknown])[] = [
  ["nothing", undefined],
  ["null", null],
  ["a string", "document.link"],
  ["an array", [link]],
  ["a map", new Map()],
  ["an empty object", {}],
];

const BODIES: KeyingVectorCase[] = [
  ...named(LINK, "body", [
    ...VALUES,
    ["a link", link],
    ["an unlink", unlink],
    [
      "a link with its keys in another order",
      Object.fromEntries(Object.entries(link).reverse()),
    ],
    ["a link with an extra key", { ...link, extra: 1 }],
    [
      "an unlink with an extra key and a bad hash",
      { ...unlink, extra: 1, containerManifestHash: "x" },
    ],
    [
      "a link without rewraps and with a bad container",
      { ...link, blobRewraps: 1, containerId: 1 },
    ],
    ["a purge", purge],
    ["a bind", bind],
    ["an event type that is no string", { ...link, eventType: 1 }],
    [
      "an event type with a lone surrogate",
      { ...link, eventType: "document.link\ud800" },
    ],
    [
      "a container with a lone surrogate",
      { ...unlink, containerId: "c\ud800" },
    ],
  ]),
  ...probes(LINK, "a link", link, (body) => ({ body })),
  ...probes(LINK, "an unlink", unlink, (body) => ({ body })),
  ...named(ATTACHMENT, "body", [
    ...VALUES,
    ["a bind", bind],
    ["a bind of a binding", { ...bind, expectedBindingId: "binding-0" }],
    ["a detach", detach],
    [
      "a detach with an expected binding",
      { ...detach, expectedBindingId: null },
    ],
    ["a bind without an expected binding", { ...detachFields }],
    ["a bind with an extra key", { ...bind, extra: 1 }],
    ["a link", link],
    ["an event type that is no string", { ...bind, eventType: 1 }],
    [
      "two ids with lone surrogates",
      { ...bind, slotId: "s\ud800", blobId: "b\udc00" },
    ],
  ]),
  ...probes(ATTACHMENT, "a bind", bind, (body) => ({ body })),
  ...probes(ATTACHMENT, "a detach", detach, (body) => ({ body })),
  ...named(PURGE, "body", [
    ...VALUES,
    ["a purge", purge],
    ["a purge with an extra key", { ...purge, extra: 1 }],
    [
      "a purge of one container",
      { ...purge, authorizingContainerManifestHashes: [hash("a1")] },
    ],
    [
      "a purge without a path",
      { ...purge, authorizingContainerManifestHashes: [] },
    ],
    [
      "a purge with a repeated hash",
      {
        ...purge,
        authorizingContainerManifestHashes: [hash("a1"), hash("a1")],
      },
    ],
    [
      "a purge with a bad hash and another type",
      {
        ...purge,
        authorizingContainerManifestHashes: [hash("a1"), "x"],
        eventType: "document.link",
      },
    ],
    [
      "a purge without a path and of another type",
      {
        ...purge,
        authorizingContainerManifestHashes: [],
        eventType: "document.link",
      },
    ],
    [
      "a purge with a repeated hash and of another type",
      {
        ...purge,
        authorizingContainerManifestHashes: [hash("a1"), hash("a1")],
        eventType: 1,
      },
    ],
    [
      "a purge of another type and without a container",
      { ...purge, eventType: "document.link", containerId: "" },
    ],
    ["a link", link],
  ]),
  ...probes(PURGE, "a purge", purge, (body) => ({ body })),
];

/** A link body whose rewraps are `blobRewraps`. */
const rewrapping = (blobRewraps: unknown) => ({
  body: { ...link, blobRewraps },
});

const REWRAPS: readonly (readonly [string, unknown])[] = [
  ...VALUES,
  ["no rewraps", []],
  ["a rewrap", [rewrap()]],
  ["two rewraps", [rewrap(), rewrap({ blobId: "blob-0" })]],
  ["a repeated blob", [rewrap(), rewrap({ contentKeyEpoch: 3 })]],
  [
    "a repeated blob after a bad rewrap",
    [rewrap({ contentKeyEpoch: 0 }), rewrap()],
  ],
  [
    "a repeated target",
    [rewrap({ targets: [target(), target({ wrappedKey: "other" })] })],
  ],
  [
    "a repeated target and no blob",
    [rewrap({ targets: [target(), target()], blobId: 1 })],
  ],
  [
    "targets that differ by their binding",
    [rewrap({ targets: [target(), target({ bindingId: "binding-2" })] })],
  ],
  [
    "targets that differ by their document",
    [rewrap({ targets: [target(), target({ documentId: "document-2" })] })],
  ],
  [
    "targets whose ids join alike",
    [
      rewrap({
        targets: [
          target({ bindingId: "a", documentId: 'b","c' }),
          target({ bindingId: 'a","b', documentId: "c" }),
        ],
      }),
    ],
  ],
  [
    "targets that differ by a lone surrogate",
    [
      rewrap({
        targets: [
          target({ bindingId: "b\ud800" }),
          target({ bindingId: "b\udc00" }),
        ],
      }),
    ],
  ],
  [
    "a repeated target with a lone surrogate",
    [
      rewrap({
        targets: [
          target({ bindingId: "b\ud800" }),
          target({ bindingId: "b\ud800" }),
        ],
      }),
    ],
  ],
  [
    "blobs that differ by a lone surrogate",
    [rewrap({ blobId: "b\ud800" }), rewrap({ blobId: "b\udc00" })],
  ],
  [
    "a repeated blob with a lone surrogate",
    [rewrap({ blobId: "b\ud800" }), rewrap({ blobId: "b\ud800" })],
  ],
  ["no targets", [rewrap({ targets: [] })]],
  ["targets that are no array", [rewrap({ targets: { 0: target() } })]],
  ["a target that is no object", [rewrap({ targets: [1] })]],
  ["a rewrap that is no object", [1]],
  ["a rewrap with an extra key", [rewrap({ extra: 1 })]],
  ["a target with an extra key", [rewrap({ targets: [target({ extra: 1 })] })]],
  [
    "metadata that is an array",
    [rewrap({ targets: [target({ wrappingMetadata: [] })] })],
  ],
  [
    "metadata that is null and a bad binding",
    [rewrap({ targets: [target({ wrappingMetadata: null, bindingId: 1 })] })],
  ],
  [
    "metadata with undefined",
    [rewrap({ targets: [target({ wrappingMetadata: { a: undefined } })] })],
  ],
  [
    "metadata with a negative zero and a bad key",
    [
      rewrap({
        targets: [target({ wrappingMetadata: { a: -0 }, wrappedKey: "" })],
      }),
    ],
  ],
  [
    "metadata with a lone surrogate",
    [
      rewrap({
        targets: [
          target({ wrappingMetadata: { b: "\ud800", a: [Number.NaN] } }),
        ],
      }),
    ],
  ],
  ["empty metadata", [rewrap({ targets: [target({ wrappingMetadata: {} })] })]],
];

const REWRAPS_CASES: KeyingVectorCase[] = [
  ...REWRAPS.map(([name, rewraps]) => ({
    name: `${LINK} of a link whose rewraps are ${name}`,
    op: LINK,
    args: rewrapping(rewraps),
  })),
  ...probes(LINK, "a link's rewrap", rewrap(), (entry) => rewrapping([entry])),
  ...probes(LINK, "a link's rewrap target", target(), (entry) =>
    rewrapping([rewrap({ targets: [entry] })]),
  ),
];

test("document access bodies answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "document/document_access_body.jsonl",
    [
      "normalizeDocumentAccessEventBody, normalizeAttachmentAccessEventBody, and",
      "normalizeDocumentPurgeAccessEventBody.",
      "Recorded from packages/crypto/src/keying/documentAccess at c03bd462e,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    [...BODIES, ...REWRAPS_CASES],
    {
      [LINK]: (args: { body: KeyingCanonicalJson }) =>
        normalizeDocumentAccessEventBody(args.body),
      [ATTACHMENT]: (args: { body: KeyingCanonicalJson }) =>
        normalizeAttachmentAccessEventBody(args.body),
      [PURGE]: (args: { body: KeyingCanonicalJson }) =>
        normalizeDocumentPurgeAccessEventBody(args.body),
    },
  );
});
