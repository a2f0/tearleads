import { expect, test } from "bun:test";
import {
  type SessionRootQuestion,
  type SessionRootReaderState,
  transitionSessionRootReader,
} from "./engineSessionRootMachine";

const question = (organizationId: string): SessionRootQuestion => ({
  organizationId,
  ownerUserId: null,
  rootSigningPublicKey: null,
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

test("an answer is committed before the next read starts", () => {
  const committing = transitionSessionRootReader(READING, {
    question: FIRST,
    type: "answered",
  });
  expect(committing).toEqual({ ...READING, status: "committing" });
  const stale = transitionSessionRootReader(committing, {
    question: NEXT,
    type: "changed",
  });
  expect(stale).toEqual({ ...READING, stale: true, status: "committing" });
  expect(
    transitionSessionRootReader(stale, {
      next: NEXT,
      question: FIRST,
      type: "read",
    }),
  ).toEqual({ question: NEXT, stale: false, status: "reading" });
  expect(
    transitionSessionRootReader(IDLE, { question: FIRST, type: "answered" }),
  ).toBe(IDLE);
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

test("a busy read waits and retries, or re-reads at once on change", () => {
  const waiting = transitionSessionRootReader(READING, {
    next: FIRST,
    question: FIRST,
    type: "busy",
  });
  expect(waiting).toEqual({ question: FIRST, status: "waitingBusy" });
  expect(
    transitionSessionRootReader(waiting, {
      next: NEXT,
      question: { ...FIRST },
      type: "busyPauseEnded",
    }),
  ).toBe(waiting);
  expect(
    transitionSessionRootReader(waiting, {
      next: NEXT,
      question: FIRST,
      type: "busyPauseEnded",
    }),
  ).toEqual({ question: NEXT, stale: false, status: "reading" });
  expect(
    transitionSessionRootReader(waiting, { question: NEXT, type: "changed" }),
  ).toEqual({ question: NEXT, stale: false, status: "reading" });
  expect(
    transitionSessionRootReader(
      { ...READING, stale: true },
      { next: NEXT, question: FIRST, type: "busy" },
    ),
  ).toEqual({ question: NEXT, stale: false, status: "reading" });
});
