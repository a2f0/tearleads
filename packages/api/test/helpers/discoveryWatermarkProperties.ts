import { expect } from "bun:test";
import type { SyncWatermark } from "@tearleads/validators/response";
import { expectedDiscoveryId } from "./discoveryTimestamp";

/** One listed row or tombstone, at a microsecond-precision discovery time. */
export interface DiscoveryChange {
  readonly id: string;
  readonly kind: "live" | "tombstone";
  readonly updatedAt: string;
}

/** A served page, its listed rows and tombstones keyed alike by `id`. */
export interface DiscoveryChangePage {
  readonly changes: ReadonlyArray<{
    readonly id: string;
    readonly updatedAt: string;
  }>;
  readonly hasMore: boolean;
  readonly nextWatermark: SyncWatermark | null;
}

// Live rows and tombstones interleave, and pairs share one timestamp, so a
// page boundary can fall between rows of equal time and between the kinds.
const MIXED_CHANGES = [
  ["live", "2026-08-31T12:00:00.000900Z"],
  ["tombstone", "2026-08-31T12:00:00.000100Z"],
  ["live", "2026-08-31T12:00:00.000100Z"],
  ["tombstone", "2026-08-31T12:00:00.000500Z"],
  ["tombstone", "2026-08-31T12:00:00.001900Z"],
  ["live", "2026-08-31T12:00:00.001100Z"],
  ["tombstone", "2026-08-31T12:00:00.001100Z"],
  ["live", "2026-08-31T12:00:00.001500Z"],
] as const;

/** The mixed changes, with ids `<idPrefix>-0000-4000-8000-00000000000<n>`. */
export function mixedDiscoveryChanges(
  idPrefix: string,
): readonly DiscoveryChange[] {
  return MIXED_CHANGES.map(([kind, updatedAt], index) => ({
    id: `${idPrefix}-0000-4000-8000-00000000000${index + 1}`,
    kind,
    updatedAt,
  }));
}

function changeKey(change: {
  readonly id: string;
  readonly updatedAt: string;
}) {
  return `${change.updatedAt}/${change.id}`;
}

/**
 * Walks the lane at every page size from 1 to the change count and expects
 * each walk to serve every change exactly once, in discovery order, with a
 * watermark naming the last change served.
 */
export async function expectWatermarksExhaustChanges(input: {
  readonly changes: readonly DiscoveryChange[];
  readonly requestPage: (
    limit: number,
    watermark: SyncWatermark | null,
  ) => Promise<DiscoveryChangePage>;
}): Promise<void> {
  const { changes } = input;
  const expectedChanges = changes.toSorted((left, right) =>
    changeKey(left).localeCompare(changeKey(right)),
  );
  // Entity timestamps remain milliseconds across all API endpoints; only
  // ordering/cursors retain database precision. This prevents false stale
  // mutation results when the same row is later returned by another endpoint.
  const expectedKeys = expectedChanges.map((change) =>
    changeKey({
      ...change,
      updatedAt: new Date(change.updatedAt).toISOString(),
    }),
  );
  for (let limit = 1; limit <= changes.length; limit += 1) {
    const receivedKeys: string[] = [];
    let watermark: SyncWatermark | null = null;

    for (let pageIndex = 0; pageIndex <= changes.length; pageIndex += 1) {
      const page = await input.requestPage(limit, watermark);
      const pageKeys = page.changes.map(changeKey).sort();
      const nextOffset = receivedKeys.length + pageKeys.length;

      expect(pageKeys).toEqual(
        expectedKeys.slice(receivedKeys.length, nextOffset).toSorted(),
      );
      expect(page.hasMore).toBe(nextOffset < expectedKeys.length);
      const expectedLastChange = expectedChanges[nextOffset - 1];
      expect(page.nextWatermark).toEqual(
        expectedLastChange
          ? {
              id: expectedDiscoveryId(),
              updatedAt: expectedLastChange.updatedAt,
            }
          : watermark,
      );
      receivedKeys.push(...pageKeys);
      if (!page.hasMore) break;
      if (!page.nextWatermark) throw new Error("Expected advancing watermark");
      watermark = page.nextWatermark;
    }

    expect(receivedKeys.toSorted()).toEqual(expectedKeys.toSorted());
    expect(new Set(receivedKeys).size).toBe(expectedKeys.length);
  }
}
