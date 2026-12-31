import { expect, test } from "bun:test";
import {
  provenWriter,
  UNKNOWN_WRITER,
  UNPROVEN_WRITER,
} from "../../../../test/helpers/rowWriters";
import { formatRowAttribution } from "./rowAttribution";

const AT = "2026-07-16T08:30:00.000Z";

test("returns null when the row has no timestamp", () => {
  expect(
    formatRowAttribution({
      currentAuthorId: "u",
      updatedAt: "",
      updatedBy: provenWriter("u"),
    }),
  ).toBeNull();
});

test("shows only the time while the writer is not known", () => {
  expect(
    formatRowAttribution({
      currentAuthorId: null,
      updatedAt: AT,
      updatedBy: UNKNOWN_WRITER,
    }),
  ).toBe("Updated 2026-07-16 08:30");
});

test("says that the writer is not verified when nothing can prove one", () => {
  expect(
    formatRowAttribution({
      currentAuthorId: null,
      updatedAt: AT,
      updatedBy: UNPROVEN_WRITER,
    }),
  ).toBe("Updated 2026-07-16 08:30, writer not verified");
});

test("labels the local writer as you", () => {
  expect(
    formatRowAttribution({
      currentAuthorId: "user-alice",
      updatedAt: AT,
      updatedBy: provenWriter("user-alice"),
    }),
  ).toBe("Updated 2026-07-16 08:30 by you");
});

test("shows a short id verbatim for another writer", () => {
  expect(
    formatRowAttribution({
      currentAuthorId: "user-alice",
      updatedAt: AT,
      updatedBy: provenWriter("user-bob"),
    }),
  ).toBe("Updated 2026-07-16 08:30 by user-bob");
});

test("truncates a long signer id", () => {
  expect(
    formatRowAttribution({
      currentAuthorId: "me",
      updatedAt: AT,
      updatedBy: provenWriter("0123456789abcdef"),
    }),
  ).toBe("Updated 2026-07-16 08:30 by 01234567…");
});
