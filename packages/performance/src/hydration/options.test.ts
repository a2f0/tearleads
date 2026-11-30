import { expect, test } from "bun:test";
import { parseHydrationOptions } from "./options";

test("defaults cover two tree sizes without added latency, documents, or statement capture", () => {
  expect(parseHydrationOptions([])).toEqual({
    folders: [50, 200],
    fanout: 10,
    samples: 3,
    latencyMs: 0,
    documentsPerFolder: 0,
    statements: false,
  });
  expect(parseHydrationOptions(["-h"])).toBeNull();
});

test("flags set each option", () => {
  expect(
    parseHydrationOptions([
      "--folders",
      "54,500",
      "--fanout",
      "40",
      "--samples",
      "1",
      "--latency-ms",
      "300",
      "--documents-per-folder",
      "2",
      "--statements",
    ]),
  ).toEqual({
    folders: [54, 500],
    fanout: 40,
    samples: 1,
    latencyMs: 300,
    documentsPerFolder: 2,
    statements: true,
  });
  expect(parseHydrationOptions(["--latency-ms", "0"])?.latencyMs).toBe(0);
  expect(
    parseHydrationOptions(["--documents-per-folder", "0"])?.documentsPerFolder,
  ).toBe(0);
});

test("invalid flags are refused", () => {
  expect(() => parseHydrationOptions(["--folders", "200,50"])).toThrow(
    "strictly ascending",
  );
  expect(() => parseHydrationOptions(["--folders", "9"])).toThrow(
    "from 10 to 10000",
  );
  expect(() => parseHydrationOptions(["--latency-ms", "5001"])).toThrow(
    "from 0 to 5000",
  );
  expect(() => parseHydrationOptions(["--latency-ms", "-1"])).toThrow(
    "from 0 to 5000",
  );
  expect(() => parseHydrationOptions(["--documents-per-folder", "51"])).toThrow(
    "from 0 to 50",
  );
  expect(() => parseHydrationOptions(["--samples"])).toThrow("needs a value");
  expect(() => parseHydrationOptions(["--documents", "5"])).toThrow(
    "Unknown option --documents",
  );
});
