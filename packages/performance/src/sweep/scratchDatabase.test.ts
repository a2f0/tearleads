import { expect, test } from "bun:test";
import { recreateStatements } from "./scratchDatabase";
import { sweepSuiteDatabases } from "./suites";

test("only a probe's own scratch database may be dropped", () => {
  expect(recreateStatements("tearleads_reload_probe")).toEqual([
    'DROP DATABASE IF EXISTS "tearleads_reload_probe" WITH (FORCE)',
    'CREATE DATABASE "tearleads_reload_probe"',
  ]);
  for (const name of Object.values(sweepSuiteDatabases))
    expect(recreateStatements(name)).toHaveLength(2);
  for (const name of [
    "tearleads_development",
    "postgres",
    'tearleads_x_probe"; DROP DATABASE postgres; --',
    "tearleads__probe",
  ])
    expect(() => recreateStatements(name)).toThrow(/scratch database/u);
});
