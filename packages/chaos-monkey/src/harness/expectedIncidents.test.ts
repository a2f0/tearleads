import { expect, test } from "bun:test";
import { ExpectedIncidents } from "./expectedIncidents";

const at = (ms: number) => new Date(ms).toISOString();

const DAMAGED = { code: "invalid_shape", operation: "document.sync" };
const REWOUND = { code: "rollback", operation: "document.content_key_rewind" };

test.each([
  ["a damaged update", "invalid_shape document.sync", DAMAGED, REWOUND],
  ["a rewound key", "rollback document.content_key_rewind", REWOUND, DAMAGED],
] as const)(
  "expects %s only for its note and while it lasts",
  (_, incident, own, others) => {
    const met = {
      ...own,
      detectedAt: at(1_500),
      lastDetectedAt: at(1_800),
      objectId: "doc",
    };
    const expected = new ExpectedIncidents();
    expect(expected.includes(met)).toBe(false);
    expected.add({ documentId: "doc", from: 1_000, incident, until: 2_000 });
    expect(expected.includes(met)).toBe(true);
    for (const change of [
      { detectedAt: at(999) },
      { lastDetectedAt: at(2_001) },
      { detectedAt: undefined },
      { lastDetectedAt: undefined },
      { objectId: "another" },
      { code: "hash_mismatch" },
      { operation: "document.link" },
      others,
    ]) {
      expect(expected.includes({ ...met, ...change })).toBe(false);
    }
    expect(expected.includes(null)).toBe(false);

    // Met again in a later period, which leaves one record of both.
    const again = { ...met, lastDetectedAt: at(5_500) };
    expect(expected.includes(again)).toBe(false);
    expected.add({ documentId: "doc", from: 5_000, incident, until: 6_000 });
    expect(expected.includes(again)).toBe(true);
    for (const between of [
      { detectedAt: at(3_000) },
      { lastDetectedAt: at(3_000) },
    ]) {
      expect(expected.includes({ ...again, ...between })).toBe(false);
    }
  },
);
