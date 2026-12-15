import { expect, test } from "bun:test";
import { recreateScratchDatabase, recreateStatements } from "./scratchDatabase";
import { sweepSuiteDatabases } from "./suites";

test("only a probe's own scratch database may be dropped", () => {
  expect(recreateStatements("tearleads_realtime_probe")).toEqual([
    'DROP DATABASE IF EXISTS "tearleads_realtime_probe" WITH (FORCE)',
    'CREATE DATABASE "tearleads_realtime_probe"',
  ]);
  for (const name of Object.values(sweepSuiteDatabases))
    expect(recreateStatements(name)).toHaveLength(2);
  for (const name of [
    "tearleads_development",
    "postgres",
    'tearleads_x_probe"; DROP DATABASE postgres; --',
    "tearleads__probe",
    "tearleads_other_probe",
  ])
    expect(() => recreateStatements(name)).toThrow(/scratch database/u);
});

test("nothing is dropped on a server that is not this machine", async () => {
  // Refused before a connection is opened: neither call can reach a server.
  await expect(
    recreateScratchDatabase(
      "postgres://me@db.example.com:5432",
      "tearleads_realtime_probe",
    ),
  ).rejects.toThrow(/loopback host/u);
  await expect(
    recreateScratchDatabase(
      "postgres://me@localhost:5432",
      "tearleads_development",
    ),
  ).rejects.toThrow(/scratch database/u);
});
