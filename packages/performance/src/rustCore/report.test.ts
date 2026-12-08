import { expect, test } from "bun:test";
import { formatReport } from "./report";
import { comparedOp, jsOnlyOp, runEntry } from "./testFixtures";

test("the report groups operations by suite and marks missing Rust arms", () => {
  const report = formatReport(
    runEntry("002-run", [
      comparedOp("pqc.sign", 18, 1, 1, "rust-wasm"),
      jsOnlyOp("hash.sha256", 0.002),
    ]),
  );
  expect(report).toContain("Active on rust-wasm: 1 / 2 operations");
  expect(report).toContain("1 compared operations): 18.00x");
  expect(report.indexOf("Post-quantum (pqc)")).toBeLessThan(
    report.indexOf("Hashing (hash)"),
  );
  expect(report).toContain(
    "| pqc.sign | 18.0000 | 1.0000 | 1.0000 | 18.00x | rust-wasm |",
  );
  expect(report).toContain(
    "| hash.sha256 | 0.002000 | - | 0.002000 | - | js |",
  );
});

test("a run with no Rust arm reports no speedup", () => {
  const report = formatReport(
    runEntry("002-run", [jsOnlyOp("hash.sha256", 0.002)]),
  );
  expect(report).toContain("0 compared operations): n/a");
  expect(report).toContain("0 migrated operations): n/a");
  expect(report).not.toContain("cold init:");
});

test("reports WASM cold init timing when present", () => {
  const base = runEntry("003-init", [
    comparedOp("pqc.sign", 18, 1, 1, "rust-wasm"),
  ]);
  const report = formatReport({
    ...base,
    wasm: { ...base.wasm, initMs: 12.34 },
  });
  expect(report).toContain("cold init: 12.34 ms");
});
