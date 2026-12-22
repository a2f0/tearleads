import { expect, test } from "bun:test";
import {
  provenWriter,
  UNKNOWN_WRITER,
  UNPROVEN_WRITER,
} from "../../../test/helpers/rowWriters";
import {
  createRowWriterResolver,
  createUnsentRowWriterResolver,
  selectAttributionSegments,
} from "./useDocumentRowWriters";

function segment(
  peerId: string,
  writerUserId: string,
  writerKeyFingerprint: string,
) {
  return {
    peerId,
    startCounter: 0,
    endCounter: 5,
    writerUserId,
    writerKeyFingerprint,
    authorityKind: "direct" as const,
  };
}

test("selectAttributionSegments uses a complete response's segments", () => {
  const segments = [segment("7", "user-alice", "fp-alice")];
  expect(
    selectAttributionSegments({
      attributionRevision: 1,
      documentId: "doc-1",
      segments,
    }),
  ).toBe(segments);
});

test("selectAttributionSegments drops a truncated response", () => {
  // A truncated list can drop a peer's conflicting segment and mis-resolve it,
  // so it must not be trusted.
  expect(
    selectAttributionSegments({
      attributionRevision: 1,
      documentId: "doc-1",
      segments: [segment("7", "user-alice", "fp-alice")],
      truncated: true,
    }),
  ).toBeNull();
});

test("selectAttributionSegments has nothing for a null response", () => {
  expect(selectAttributionSegments(null)).toBeNull();
});

const ALICE_AT_7 = [segment("7", "user-alice", "fp-alice")];
const NO_SIGNATURES: typeof ALICE_AT_7 = [];
const TWO_SIGNERS_AT_7 = [
  ...ALICE_AT_7,
  { ...segment("7", "user-bob", "fp-bob"), startCounter: 5, endCounter: 9 },
];

test.each(["complete", "unsettled"] as const)(
  "resolves a peer to its server-verified writer, the server copy being %s",
  (serverCopy) => {
    const resolve = createRowWriterResolver(ALICE_AT_7, serverCopy);

    expect(resolve("7")).toEqual(provenWriter("user-alice"));
    // The name in the row does not matter.
    expect(resolve("7", "user-bob")).toEqual(provenWriter("user-alice"));
  },
);

test.each([
  { peer: "9", segments: ALICE_AT_7, why: "a peer without a signature" },
  { peer: null, segments: ALICE_AT_7, why: "a row without a peer" },
  { peer: "7", segments: TWO_SIGNERS_AT_7, why: "a peer with two signers" },
  { peer: "7", segments: NO_SIGNATURES, why: "a document without signatures" },
])(
  "$why is unproven only when the server has all changes",
  ({ peer, segments }) => {
    const complete = createRowWriterResolver(segments, "complete");
    expect(complete(peer)).toEqual(UNPROVEN_WRITER);
    // Nor does the name in the row stand in for a signature.
    expect(complete(peer, "user-alice")).toEqual(UNPROVEN_WRITER);

    const unsettled = createRowWriterResolver(segments, "unsettled");
    expect(unsettled(peer, "user-alice")).toEqual(UNKNOWN_WRITER);
  },
);

test("nothing is unproven while no signatures are read", () => {
  const resolve = createRowWriterResolver(null, "complete");

  expect(resolve("7", "user-alice")).toEqual(UNKNOWN_WRITER);
  expect(resolve(null)).toEqual(UNKNOWN_WRITER);
});

test("an unsent document proves only the rows of the account that reads it", () => {
  const resolve = createUnsentRowWriterResolver("user-alice");

  expect(resolve("7", "user-alice")).toEqual(provenWriter("user-alice"));
  expect(resolve("7", "user-bob")).toEqual(UNKNOWN_WRITER);
  expect(resolve("7", "")).toEqual(UNKNOWN_WRITER);
  expect(resolve("7")).toEqual(UNKNOWN_WRITER);
});

test("an unsent document proves no name while nobody is signed in", () => {
  const resolve = createUnsentRowWriterResolver(null);

  expect(resolve("7", "user-alice")).toEqual(UNKNOWN_WRITER);
  expect(resolve("7", "")).toEqual(UNKNOWN_WRITER);
});
