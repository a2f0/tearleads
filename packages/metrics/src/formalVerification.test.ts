import { describe, expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  countAbstractionMapRows,
  countVectorCases,
  inspectFormalSurface,
  isFormalSourcePath,
  summarizeDurations,
} from "./formalInspect";
import {
  FORMAL_VERIFICATION_SCHEMA_VERSION,
  type FormalVerificationDay,
  findPendingFormalDays,
  formatFormalVerificationHistory,
  loadFormalVerificationHistory,
  mergeFormalDays,
  parseFormalVerificationHistory,
} from "./formalVerification";

const dataPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "data",
  "formalVerification.json",
);

const REV_A = "a".repeat(40);
const REV_B = "b".repeat(40);

function day(
  date: string,
  revision: string,
  models = 1,
): FormalVerificationDay {
  return {
    date,
    revision,
    tla: {
      specs: models,
      lines: 10,
      registeredModels: models,
      negativeControls: 2,
      modelCheckSeconds: 30,
      negativeControlSeconds: 4,
      abstractionMapRows: 3,
    },
    lean: {
      files: 1,
      lines: 20,
      theorems: 2,
      lemmas: 0,
      vectorFiles: 1,
      vectorCases: 5,
    },
    rust: { kaniProofs: 1, boleroTargets: 2, seedFiles: 1, seedCases: 3 },
  };
}

function historyText(days: readonly unknown[]): string {
  return JSON.stringify({
    schemaVersion: FORMAL_VERIFICATION_SCHEMA_VERSION,
    generatedAt: "2026-12-21T00:00:00.000Z",
    days,
  });
}

describe("formal verification history", () => {
  test("round-trips through the one-day-per-line format", () => {
    const history = {
      schemaVersion: FORMAL_VERIFICATION_SCHEMA_VERSION,
      generatedAt: "2026-12-21T00:00:00.000Z",
      days: [day("2026-12-20", REV_A), day("2026-12-21", REV_B, 2)],
    };
    const text = formatFormalVerificationHistory(history);
    expect(
      text.split("\n").filter((line) => line.startsWith("    {")),
    ).toHaveLength(2);
    expect(parseFormalVerificationHistory(text)).toEqual(history);
  });

  test("rejects extra, missing, and mistyped keys and out-of-order days", () => {
    const good = day("2026-12-20", REV_A);
    expect(() =>
      parseFormalVerificationHistory(
        historyText([{ ...good, tla: { ...good.tla, extra: 1 } }]),
      ),
    ).toThrow("Unexpected key days[0].tla.extra");
    const { kaniProofs: _dropped, ...rustWithoutKani } = good.rust;
    expect(() =>
      parseFormalVerificationHistory(
        historyText([{ ...good, rust: rustWithoutKani }]),
      ),
    ).toThrow("Missing key days[0].rust.kaniProofs");
    expect(() =>
      parseFormalVerificationHistory(
        historyText([{ ...good, lean: { ...good.lean, theorems: -1 } }]),
      ),
    ).toThrow("days[0].lean.theorems");
    expect(() =>
      parseFormalVerificationHistory(
        historyText([{ ...good, revision: "abc" }]),
      ),
    ).toThrow("full commit OID");
    expect(() =>
      parseFormalVerificationHistory(
        historyText([good, day("2026-12-20", REV_B)]),
      ),
    ).toThrow("must follow");
    expect(() =>
      parseFormalVerificationHistory(
        JSON.stringify({ schemaVersion: 2, generatedAt: "x", days: [] }),
      ),
    ).toThrow("schemaVersion");
  });

  test("measures only new or moved commit days and keeps HEAD's order", () => {
    const targets = [
      { date: "2026-12-19", revision: REV_A },
      { date: "2026-12-20", revision: REV_B },
      { date: "2026-12-21", revision: REV_A },
    ];
    const recorded = [
      day("2026-12-18", REV_A),
      day("2026-12-19", REV_A),
      day("2026-12-20", REV_A),
    ];
    expect(findPendingFormalDays(targets, recorded, false)).toEqual(
      targets.slice(1),
    );
    expect(findPendingFormalDays(targets, recorded, true)).toEqual(targets);
    const measured = [day("2026-12-20", REV_B, 3), day("2026-12-21", REV_A, 4)];
    expect(
      mergeFormalDays(targets, recorded, measured).map((entry) => [
        entry.date,
        entry.tla.registeredModels,
      ]),
    ).toEqual([
      ["2026-12-19", 1],
      ["2026-12-20", 3],
      ["2026-12-21", 4],
    ]);
  });

  test("the committed backfill parses and covers every commit day from 2026-03-21", async () => {
    const history = await loadFormalVerificationHistory(dataPath);
    expect(history.days[0]?.date).toBe("2026-03-21");
    const latest = history.days.at(-1);
    expect(latest?.tla.registeredModels).toBeGreaterThan(0);
    expect(latest?.lean.theorems).toBeGreaterThan(0);
    expect(latest?.rust.kaniProofs).toBeGreaterThan(0);
  });
});

describe("formal surface inspection", () => {
  test("selects formal sources and skips Lake output and unrelated files", () => {
    expect(isFormalSourcePath("formal/tla/realtime/Fanout.tla")).toBe(true);
    expect(isFormalSourcePath("formal/lean/Tearleads/Access.lean")).toBe(true);
    expect(isFormalSourcePath("formal/lean/.lake/build/Foo.lean")).toBe(false);
    expect(
      isFormalSourcePath("packages/core/crates/tearleads-fuzz/seeds/x.hex"),
    ).toBe(true);
    expect(isFormalSourcePath("packages/core/crates/x/Cargo.toml")).toBe(false);
    expect(isFormalSourcePath("packages/api/src/index.ts")).toBe(false);
  });

  test("reads durations, abstraction maps, and vector fixtures", () => {
    expect(
      summarizeDurations(
        "# header\n257 a.tla|a.cfg\n\n16 control-b\nbad line\n",
      ),
    ).toEqual({ entries: 2, seconds: 273 });
    const doc = [
      "See [Model](Model.tla).",
      "",
      "| Model action | Production seam |",
      "| --- | --- |",
      "| `Send` | `sendMessage` |",
      "| `Recv` | `receive` |",
      "",
      "| Other | Table |",
      "| --- | --- |",
      "| a | b |",
      "| Model action or predicate | Production implementation |",
      "| :-- | :-- |",
      "| `Ack` | `ack` |",
    ].join("\n");
    expect(countAbstractionMapRows(doc)).toBe(3);
    expect(
      countVectorCases(
        JSON.stringify({ $generated: "x", bounds: {}, a: [1, 2], b: [3] }),
      ),
    ).toBe(3);
    expect(countVectorCases("[1,2,3,4]")).toBe(4);
    expect(countVectorCases("not json")).toBe(0);
  });

  test("counts each layer and prefers the formal/tla registries", () => {
    const surface = inspectFormalSurface([
      {
        path: "formal/tla/a/A.tla",
        content: "---- MODULE A ----\n\nInit == 1\n",
      },
      { path: "formal/a/Old.tla", content: "x\n" },
      {
        path: "formal/tla/protocol-models.txt",
        content: "# c\nA|A.cfg\nB|B.cfg\n",
      },
      { path: "formal/protocol-models.txt", content: "A|A.cfg\n" },
      {
        path: "formal/tla/protocol-model-durations.txt",
        content: "# c\n12 A|A.cfg\n3 B|B.cfg\n",
      },
      {
        path: "formal/tla/protocol-negative-control-durations.txt",
        content: "5 neg-a\n",
      },
      {
        path: "formal/tla/a/A.md",
        content:
          "| Model action | Production seam |\n| --- | --- |\n| `Init` | `init` |\n",
      },
      {
        path: "formal/lean/T.lean",
        content:
          "theorem t1 : True := trivial\nprivate theorem t2 : True := trivial\n@[simp] theorem t3 : True := trivial\nlemma l1 : True := trivial\n-- theorem in comment\n",
      },
      {
        path: "formal/lean/.lake/build/X.lean",
        content: "theorem hidden : True := trivial\n",
      },
      { path: "formal/lean/vectors/v.json", content: '{"cases":[1,2]}' },
      {
        path: "packages/core/crates/tearleads-fuzz/src/k.rs",
        content: [
          "//! `#[kani::proof]` and bolero::check!() in docs",
          "#[kani::proof]",
          "fn p() {}",
          "    bolero::check!().for_each(|_| {});",
          '    let s = "bolero::check!() calls";',
        ].join("\n"),
      },
      {
        path: "packages/core/crates/tearleads-fuzz/seeds/s.hex",
        content: "# target\n# empty\nempty\nabcd\n\n",
      },
      { path: "packages/api/src/x.tla", content: "ignored\n" },
    ]);
    expect(surface).toEqual({
      tla: {
        specs: 2,
        lines: 3,
        registeredModels: 2,
        negativeControls: 1,
        modelCheckSeconds: 15,
        negativeControlSeconds: 5,
        abstractionMapRows: 1,
      },
      lean: {
        files: 1,
        lines: 5,
        theorems: 3,
        lemmas: 1,
        vectorFiles: 1,
        vectorCases: 2,
      },
      rust: { kaniProofs: 1, boleroTargets: 1, seedFiles: 1, seedCases: 2 },
    });
  });

  test("a day without any formal files counts every layer as 0", () => {
    const surface = inspectFormalSurface([
      { path: "README.md", content: "# tearleads\n" },
    ]);
    expect(Object.values(surface.tla).every((value) => value === 0)).toBe(true);
    expect(Object.values(surface.lean).every((value) => value === 0)).toBe(
      true,
    );
    expect(Object.values(surface.rust).every((value) => value === 0)).toBe(
      true,
    );
  });
});
