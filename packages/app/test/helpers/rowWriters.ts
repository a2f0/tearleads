import { within } from "@testing-library/react";
import type {
  RowWriter,
  RowWriterResolver,
} from "../../src/stores/documents/useDocumentRowWriters";

export const UNKNOWN_WRITER: RowWriter = { status: "unknown" };
export const UNPROVEN_WRITER: RowWriter = { status: "unproven" };

export function provenWriter(userId: string): RowWriter {
  return { status: "proven", userId };
}

/** Proves the given users by their peers, and has nothing for any other peer. */
export function rowWritersByPeer(
  users: Readonly<Record<string, string>>,
): RowWriterResolver {
  return (peer) => {
    const userId = peer === null ? undefined : users[peer];
    return userId === undefined ? UNPROVEN_WRITER : provenWriter(userId);
  };
}

/** What a row's attribution says after its times: created, then updated. */
export function writersInAttribution(attribution: HTMLElement): string[] {
  return within(attribution)
    .getAllByText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/u)
    .map((line) => (line.textContent ?? "").slice("2026-07-16 08:30".length));
}
