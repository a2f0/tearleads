import { formatCompactDisplayId } from "@tearleads/client-sdk/engine-workflows";
import type { RowWriter } from "../../../stores/documents/useDocumentRowWriters";

const UNPROVEN_WRITER_NOTE = "writer not verified";

// The bare writer token for an attribution: "you" when the writer is the local
// signer, the resolved roster display name when available, a canonical compact
// id otherwise, or null when there is no writer (an unresolved peer, or a
// row/cell written unauthenticated).
export function formatWriterLabel(
  writerUserId: string | null,
  currentAuthorId: string | null,
  displayNames?: ReadonlyMap<string, string> | undefined,
): string | null {
  const author = (writerUserId ?? "").trim();
  if (author.length === 0) {
    return null;
  }
  if (author === currentAuthorId) {
    return "you";
  }
  const resolved = displayNames?.get(author)?.trim();
  return resolved && resolved.length > 0
    ? resolved
    : formatCompactDisplayId(author);
}

// "<time> by <who>" for a proven writer, just "<time>" while the writer is not
// known, or "<time>" and a note when it is certain that nothing proves one. Null
// when there is no timestamp. The verb ("Updated"/"Created") is supplied by the
// caller (or the surrounding label), so this stays reusable.
export function formatRowByline(params: {
  currentAuthorId: string | null;
  at: string;
  by: RowWriter;
}): string | null {
  const when = params.at.trim();
  if (when.length === 0) {
    return null;
  }

  // Trim the ISO timestamp to minute precision, e.g. "2026-07-16 08:30".
  const readableWhen = when.replace("T", " ").slice(0, 16);
  switch (params.by.status) {
    case "proven": {
      const who = formatWriterLabel(params.by.userId, params.currentAuthorId);
      return who === null ? readableWhen : `${readableWhen} by ${who}`;
    }
    case "unknown":
      return readableWhen;
    case "unproven":
      return `${readableWhen}, ${UNPROVEN_WRITER_NOTE}`;
  }
}

// Render a row's "who last edited this, and when" line from its stored
// attribution: "Updated 2026-07-16 08:30 by you", or null when the row predates
// attribution.
export function formatRowAttribution(params: {
  currentAuthorId: string | null;
  updatedAt: string;
  updatedBy: RowWriter;
}): string | null {
  const byline = formatRowByline({
    at: params.updatedAt,
    by: params.updatedBy,
    currentAuthorId: params.currentAuthorId,
  });
  return byline === null ? null : `Updated ${byline}`;
}
