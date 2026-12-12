import { describe, expect, it } from "bun:test";
import { parseBoleroTargets, parseSeedFile } from "./libfuzzerCorpus";

describe("parseSeedFile", () => {
  it("decodes hex and empty seeds after the target header", () => {
    const parsed = parseSeedFile(
      "a.hex",
      "\n# target: mod::fuzz_fn\n# note\nempty\n00ff\r\n  DEADbeef  \n",
    );
    expect(parsed.target).toBe("mod::fuzz_fn");
    expect(parsed.seeds.map((seed) => [...seed])).toEqual([
      [],
      [0x00, 0xff],
      [0xde, 0xad, 0xbe, 0xef],
    ]);
  });

  it("rejects a file whose first line is not the target header", () => {
    expect(() => parseSeedFile("a.hex", "# note\n# target: m::f\n00")).toThrow(
      "error: a.hex:1: expected '# target: <module>::<test_fn>'",
    );
  });

  it("rejects a target without a module path", () => {
    expect(() => parseSeedFile("a.hex", "# target: fuzz_fn\n00")).toThrow(
      "error: a.hex:1: invalid target path 'fuzz_fn'",
    );
  });

  it("rejects odd-length and non-hex seeds with their line", () => {
    expect(() => parseSeedFile("a.hex", "# target: m::f\nabc")).toThrow(
      "error: a.hex:2: invalid hex seed",
    );
    expect(() => parseSeedFile("a.hex", "# target: m::f\n00\nzz")).toThrow(
      "error: a.hex:3: invalid hex seed",
    );
  });

  it("rejects a file with no seeds", () => {
    expect(() => parseSeedFile("a.hex", "# target: m::f\n# none\n")).toThrow(
      "error: a.hex: missing target header or seeds",
    );
  });
});

describe("parseBoleroTargets", () => {
  it("returns sorted unique test names from JSON lines only", () => {
    const output = [
      "   Compiling tearleads-fuzz",
      '{"test":"m::b","kind":"test"}',
      '  {"test":"m::a"}',
      '{"test":"m::b"}',
      '{"test":""}',
      '{"other":1}',
    ].join("\n");
    expect(parseBoleroTargets(output)).toEqual(["m::a", "m::b"]);
  });

  it("fails when no targets are listed", () => {
    expect(() => parseBoleroTargets("warning: nothing\n")).toThrow(
      "error: cargo-bolero list returned no targets for tearleads-fuzz",
    );
  });
});
