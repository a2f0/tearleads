import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { moduleDeclaresToken } from "./lintFormalAbstractionMaps";
import { modelNegativeControls } from "./negative-controls/protocolNegativeControlConfig";
import {
  NEGATIVE_CONTROLS,
  parseConfig,
  renderNegativeControlConfig,
  violationPattern,
} from "./protocolNegativeControls";

const repoRoot = join(import.meta.dir, "../..");

const SAMPLE = `SPECIFICATION Spec

CONSTANTS
  Devices = {d1, d2}
  Locked = TRUE
CONSTANT Inline = 3

INVARIANT TypeOK
INVARIANT NoLoss

PROPERTY Monotone
PROPERTY Eventually
`;

test("parses block and inline constants, invariants, and properties", () => {
  expect(parseConfig(SAMPLE)).toEqual({
    specification: "Spec",
    constants: [
      ["Devices", "{d1, d2}"],
      ["Locked", "TRUE"],
      ["Inline", "3"],
    ],
    invariants: ["TypeOK", "NoLoss"],
    properties: ["Monotone", "Eventually"],
  });
});

test("refuses configuration features it cannot reproduce", () => {
  expect(() => parseConfig("SPECIFICATION Spec\nCONSTRAINT Bound\n")).toThrow(
    "not supported",
  );
  expect(() => parseConfig("INVARIANT TypeOK\n")).toThrow("no SPECIFICATION");
});

test("renders the override and only the expected check", () => {
  const rendered = renderNegativeControlConfig(parseConfig(SAMPLE), {
    id: "sample",
    module: "formal/x/Sample.tla",
    config: "formal/x/Sample.cfg",
    constants: { Locked: "FALSE" },
    expect: { kind: "invariant", name: "NoLoss" },
    why: "sample",
  });
  expect(rendered).toBe(`SPECIFICATION Spec

CONSTANTS
  Devices = {d1, d2}
  Locked = FALSE
  Inline = 3

INVARIANT NoLoss
`);
});

test("refuses an override the base does not assign or a check it does not run", () => {
  const base = parseConfig(SAMPLE);
  const control = {
    id: "sample",
    module: "formal/x/Sample.tla",
    config: "formal/x/Sample.cfg",
    why: "sample",
  };
  expect(() =>
    renderNegativeControlConfig(base, {
      ...control,
      constants: { Missing: "TRUE" },
      expect: { kind: "invariant", name: "NoLoss" },
    }),
  ).toThrow("does not assign");
  expect(() =>
    renderNegativeControlConfig(base, {
      ...control,
      constants: {},
      expect: { kind: "invariant", name: "Monotone" },
    }),
  ).toThrow("does not check");
  expect(() =>
    renderNegativeControlConfig(base, {
      ...control,
      constants: {},
      expect: { kind: "liveness", name: "NoLoss" },
    }),
  ).toThrow("does not check");
});

test("matches TLC's exact violation reports", () => {
  expect(
    violationPattern({ kind: "invariant", name: "NoLoss" }).test(
      "Error: Invariant NoLoss is violated.\n",
    ),
  ).toBe(true);
  expect(
    violationPattern({ kind: "action", name: "Monotone" }).test(
      "Error: Action property Monotone is violated.\n",
    ),
  ).toBe(true);
  expect(
    violationPattern({ kind: "liveness", name: "Eventually" }).test(
      "Error: Temporal properties were violated.\n",
    ),
  ).toBe(true);
  expect(
    violationPattern({ kind: "invariant", name: "NoLoss" }).test(
      "Error: Invariant TypeOK is violated.\n",
    ),
  ).toBe(false);
});

test("modelNegativeControls parses multi-overrides, prefixes, and rejects malformed inputs", () => {
  const parsed = modelNegativeControls(
    "formal/x/Sample",
    `
    # Comment lines document isolation choices and are ignored.
    multi-override | A=FALSE, B=TRUE | liveness:Progress | tests liveness
    action-check | C=FALSE | action:Monotone | tests action
    default-invariant | D=TRUE | Safety | tests invariant
    `,
  );
  expect(parsed.map(({ id, module, config }) => [id, module, config])).toEqual([
    ["multi-override", "formal/x/Sample.tla", "formal/x/Sample.cfg"],
    ["action-check", "formal/x/Sample.tla", "formal/x/Sample.cfg"],
    ["default-invariant", "formal/x/Sample.tla", "formal/x/Sample.cfg"],
  ]);
  const customCfg = modelNegativeControls(
    "formal/x/Sample",
    "custom-cfg | A=FALSE | Safety | tests alternate cfg",
    "formal/x/SampleAdversary.cfg",
  );
  expect(customCfg).toEqual([
    {
      id: "custom-cfg",
      module: "formal/x/Sample.tla",
      config: "formal/x/SampleAdversary.cfg",
      constants: { A: "FALSE" },
      expect: { kind: "invariant", name: "Safety" },
      why: "tests alternate cfg",
    },
  ]);
  expect(
    parsed.map(({ constants, expect: check, why }) => [constants, check, why]),
  ).toEqual([
    [
      { A: "FALSE", B: "TRUE" },
      { kind: "liveness", name: "Progress" },
      "tests liveness",
    ],
    [{ C: "FALSE" }, { kind: "action", name: "Monotone" }, "tests action"],
    [{ D: "TRUE" }, { kind: "invariant", name: "Safety" }, "tests invariant"],
  ]);

  for (const [row, expected] of [
    ["missing-fields | A=FALSE | Safe", "malformed negative-control row"],
    [
      "bad-override | A=TRUE=FALSE | Safe | extra equals",
      "invalid negative-control override",
    ],
    [
      "dup-override | A=TRUE,A=FALSE | Safe | duplicate key",
      "duplicate negative-control override",
    ],
    [
      "bad-prefix | A=FALSE | temporal:Safe | unknown kind",
      "invalid negative-control expectation",
    ],
    [
      "extra-colon | A=FALSE | liveness:Foo:Bar | extra colon",
      "invalid negative-control expectation",
    ],
  ] as const) {
    expect(() => modelNegativeControls("formal/x/Sample", row)).toThrow(
      expected,
    );
  }
});

test("every registered control names files, constants, and checks that exist", () => {
  const ids = new Set<string>();
  for (const control of NEGATIVE_CONTROLS) {
    expect(ids.has(control.id)).toBe(false);
    ids.add(control.id);
    const modulePath = join(repoRoot, control.module);
    const configPath = join(repoRoot, control.config);
    expect(existsSync(modulePath)).toBe(true);
    expect(existsSync(configPath)).toBe(true);
    const module = readFileSync(modulePath, "utf8");
    for (const name of Object.keys(control.constants)) {
      expect(moduleDeclaresToken(module, name)).toBe(true);
    }
    expect(moduleDeclaresToken(module, control.expect.name)).toBe(true);
    expect(() =>
      renderNegativeControlConfig(
        parseConfig(readFileSync(configPath, "utf8")),
        control,
      ),
    ).not.toThrow();
  }
});
