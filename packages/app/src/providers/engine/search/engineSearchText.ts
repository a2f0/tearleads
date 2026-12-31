import type { DocumentSearchSnippetSegment } from "@tearleads/client-sdk";

const WINDOW_RADIUS_CHARS = 70;
const MAX_WINDOW_CHARS = 180;

export function foldSearchText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Mn}+/gu, "")
    .toLowerCase();
}

export function tokenizeSearchQuery(query: string): string[] {
  return foldSearchText(query)
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

export function extractFoldedWords(foldedText: string): string[] {
  return foldedText.split(/[^\p{L}\p{N}]+/gu).filter((word) => word.length > 0);
}

interface FoldedTextMapping {
  readonly folded: string;
  readonly rawEnds: number[];
  readonly rawStarts: number[];
}

function buildFoldedTextMapping(text: string): FoldedTextMapping {
  let folded = "";
  const rawStarts: number[] = [];
  const rawEnds: number[] = [];
  let rawCursor = 0;

  for (const ch of text) {
    const rawStart = rawCursor;
    const rawEnd = rawStart + ch.length;
    rawCursor = rawEnd;
    const piece = ch
      .normalize("NFD")
      .replace(/\p{Mn}+/gu, "")
      .toLowerCase();
    if (piece.length === 0) {
      // Attach trailing combining marks to the preceding base character's span.
      if (rawEnds.length > 0) {
        rawEnds[rawEnds.length - 1] = rawEnd;
      }
      continue;
    }
    folded += piece;
    for (let i = 0; i < piece.length; i += 1) {
      rawStarts.push(rawStart);
      rawEnds.push(rawEnd);
    }
  }

  return { folded, rawEnds, rawStarts };
}

function collectFoldedHighlightSpans(
  mapping: FoldedTextMapping,
  foldedTokens: ReadonlyArray<string>,
): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const token of foldedTokens) {
    if (token.length === 0) continue;
    let index = mapping.folded.indexOf(token);
    while (index >= 0) {
      const endIndex = index + token.length - 1;
      const start = mapping.rawStarts[index];
      const end = mapping.rawEnds[endIndex];
      if (start !== undefined && end !== undefined) {
        spans.push([start, end]);
      }
      index = mapping.folded.indexOf(token, index + token.length);
    }
  }
  return spans;
}

function mergeSpans(spans: Array<[number, number]>): Array<[number, number]> {
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) {
      last[1] = Math.max(last[1], span[1]);
    } else {
      merged.push([span[0], span[1]]);
    }
  }
  return merged;
}

function segmentsForSpans(
  text: string,
  spans: ReadonlyArray<readonly [number, number]>,
  rangeStart: number,
  rangeEnd: number,
): DocumentSearchSnippetSegment[] {
  const segments: DocumentSearchSnippetSegment[] = [];
  let cursor = rangeStart;
  for (const [spanStart, spanEnd] of spans) {
    if (spanEnd <= rangeStart || spanStart >= rangeEnd) continue;
    const clampedStart = Math.max(spanStart, rangeStart);
    const clampedEnd = Math.min(spanEnd, rangeEnd);
    if (clampedStart > cursor) {
      segments.push({
        highlighted: false,
        text: text.slice(cursor, clampedStart),
      });
    }
    segments.push({
      highlighted: true,
      text: text.slice(clampedStart, clampedEnd),
    });
    cursor = clampedEnd;
  }
  if (cursor < rangeEnd) {
    segments.push({
      highlighted: false,
      text: text.slice(cursor, rangeEnd),
    });
  }
  return segments;
}

export function buildHighlightSegments(
  text: string,
  foldedTokens: ReadonlyArray<string>,
): ReadonlyArray<DocumentSearchSnippetSegment> {
  if (text.length === 0 || foldedTokens.length === 0) {
    return text.length > 0 ? [{ highlighted: false, text }] : [];
  }
  const mapping = buildFoldedTextMapping(text);
  const spans = mergeSpans(collectFoldedHighlightSpans(mapping, foldedTokens));
  if (spans.length === 0) {
    return [{ highlighted: false, text }];
  }
  return segmentsForSpans(text, spans, 0, text.length);
}

export function buildWindowedNotesSegments(
  rawNotes: string,
  foldedTokens: ReadonlyArray<string>,
): ReadonlyArray<DocumentSearchSnippetSegment> | null {
  const inline = rawNotes.replaceAll(/\s+/gu, " ").trim();
  if (inline.length === 0 || foldedTokens.length === 0) return null;
  const mapping = buildFoldedTextMapping(inline);
  const spans = mergeSpans(collectFoldedHighlightSpans(mapping, foldedTokens));
  const first = spans[0];
  if (!first) return null;
  if (inline.length <= MAX_WINDOW_CHARS) {
    return segmentsForSpans(inline, spans, 0, inline.length);
  }
  const windowStart = Math.max(0, first[0] - WINDOW_RADIUS_CHARS);
  const windowEnd = Math.min(inline.length, windowStart + MAX_WINDOW_CHARS);
  const segments = segmentsForSpans(inline, spans, windowStart, windowEnd);
  if (windowStart > 0) {
    segments.unshift({ highlighted: false, text: "…" });
  }
  if (windowEnd < inline.length) {
    segments.push({ highlighted: false, text: "…" });
  }
  return segments;
}
