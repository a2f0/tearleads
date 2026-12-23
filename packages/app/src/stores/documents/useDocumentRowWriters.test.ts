import { expect, test } from "bun:test";
import { versionOf } from "../../../test/helpers/attributionReads";
import {
  provenWriter,
  UNKNOWN_WRITER,
  UNPROVEN_WRITER,
} from "../../../test/helpers/rowWriters";
import {
  createRowWriterResolver,
  createUnsentRowWriterResolver,
  selectAttributionAnswer,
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

const ALICE_AT_7 = [segment("7", "user-alice", "fp-alice")];
const NO_SIGNATURES: typeof ALICE_AT_7 = [];
const BOB_LATER_AT_7 = {
  ...segment("7", "user-bob", "fp-bob"),
  startCounter: 5,
  endCounter: 9,
};
const TWO_SIGNERS_AT_7 = [...ALICE_AT_7, BOB_LATER_AT_7];

const response = (segments: typeof ALICE_AT_7) => ({
  attributionRevision: 1,
  documentId: "doc-1",
  segments,
});
const VERSION = versionOf(["7", 9], ["9", 2]);
/** The answer for `version`, or an early one if that is null. */
const answerOf = (segments: typeof ALICE_AT_7, version: string | null) =>
  selectAttributionAnswer(response(segments), version);

test("an answer for a version has only what lies within it", () => {
  const ahead = [...TWO_SIGNERS_AT_7, segment("8", "user-bob", "fp-bob")];
  const select = (version: string) => answerOf(ahead, version)?.segments;

  expect(select(versionOf(["7", 5]))).toEqual(ALICE_AT_7);
  expect(select(versionOf(["7", 6]))).toEqual(TWO_SIGNERS_AT_7);
  expect(select(versionOf(["7", 9], ["8", 1]))).toEqual(ahead);
  expect(select(versionOf())).toEqual([]);
});

test("an early answer has all that the server had, and no version", () => {
  expect(answerOf(TWO_SIGNERS_AT_7, null)).toEqual({
    kind: "early",
    segments: TWO_SIGNERS_AT_7,
  });
});

test.each([VERSION, null])(
  "a cut-off response is no answer for %p",
  (version) => {
    // A truncated list can drop a peer's conflicting segment and mis-resolve it,
    // so it must not be trusted.
    const cutOff = { ...response(ALICE_AT_7), truncated: true };
    expect(selectAttributionAnswer(cutOff, version)).toBeNull();
    expect(selectAttributionAnswer(null, version)).toBeNull();
  },
);

test.each([
  { answer: answerOf(ALICE_AT_7, VERSION), version: VERSION },
  { answer: answerOf(ALICE_AT_7, VERSION), version: null },
  { answer: answerOf(ALICE_AT_7, null), version: null },
  { answer: answerOf(ALICE_AT_7, null), version: VERSION },
])("resolves a peer to its server-verified writer with %o", (read) => {
  const resolve = createRowWriterResolver(read.answer, read.version);

  expect(resolve("7")).toEqual(provenWriter("user-alice"));
  // The name in the row does not matter.
  expect(resolve("7", "user-bob")).toEqual(provenWriter("user-alice"));
});

test.each([
  { peer: "9", segments: ALICE_AT_7, why: "a peer without a signature" },
  { peer: null, segments: ALICE_AT_7, why: "a row without a peer" },
  { peer: "7", segments: TWO_SIGNERS_AT_7, why: "a peer with two signers" },
  { peer: "7", segments: NO_SIGNATURES, why: "a document without signatures" },
])(
  "$why is unproven only by the answer for the version of the complete copy",
  ({ peer, segments }) => {
    const answer = answerOf(segments, VERSION);
    // The same version, written in another order.
    const same = versionOf(["9", 2], ["7", 9]);
    const complete = createRowWriterResolver(answer, same);
    expect(complete(peer)).toEqual(UNPROVEN_WRITER);
    // Nor does the name in the row stand in for a signature.
    expect(complete(peer, "user-alice")).toEqual(UNPROVEN_WRITER);

    const early = answerOf(segments, null);
    for (const unsettled of [
      createRowWriterResolver(answer, null),
      createRowWriterResolver(answer, versionOf(["7", 9], ["9", 3])),
      createRowWriterResolver(early, VERSION),
      createRowWriterResolver(early, null),
      createRowWriterResolver(null, VERSION),
    ]) {
      expect(unsettled(peer, "user-alice")).toEqual(UNKNOWN_WRITER);
    }
  },
);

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
