import { expect, test } from "bun:test";
import {
  type SessionRootQuestion,
  type SessionRootReaderState,
  transitionSessionRootReader,
} from "./engineSessionRootMachine";

const question = (organizationId: string): SessionRootQuestion => ({
  organizationId,
  ownerUserId: null,
  signingFingerprint: "fp",
  userId: "alice",
});
const FIRST = question("org-1");
const NEXT = question("org-2");
const IDLE: SessionRootReaderState = { status: "idle" };
const READING: SessionRootReaderState = {
  question: FIRST,
  stale: false,
  status: "reading",
};

test("one read runs at a time and changes lead to one more", () => {
  const started = transitionSessionRootReader(IDLE, {
    question: FIRST,
    type: "changed",
  });
  expect(started).toEqual(READING);
  const stale = transitionSessionRootReader(started, {
    question: NEXT,
    type: "changed",
  });
  expect(stale).toEqual({ ...READING, stale: true });
  expect(
    transitionSessionRootReader(stale, { question: NEXT, type: "changed" }),
  ).toBe(stale);
  expect(
    transitionSessionRootReader(stale, {
      next: NEXT,
      question: FIRST,
      type: "read",
    }),
  ).toEqual({ question: NEXT, stale: false, status: "reading" });
});

test("a read ends idle, and an answer to another question changes nothing", () => {
  expect(
    transitionSessionRootReader(READING, {
      next: FIRST,
      question: FIRST,
      type: "read",
    }),
  ).toEqual(IDLE);
  expect(
    transitionSessionRootReader(READING, {
      next: FIRST,
      question: { ...FIRST },
      type: "read",
    }),
  ).toBe(READING);
});

test("without an identity nothing is read, and stopping is final", () => {
  expect(
    transitionSessionRootReader(IDLE, { question: null, type: "changed" }),
  ).toEqual(IDLE);
  const stopped = transitionSessionRootReader(READING, { type: "stopped" });
  expect(stopped).toEqual({ status: "stopped" });
  expect(
    transitionSessionRootReader(stopped, { question: FIRST, type: "changed" }),
  ).toBe(stopped);
});
