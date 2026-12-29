import { describe, expect, test } from "bun:test";
import { getDefaultApiServiceRuntime } from "../runtime";
import {
  runTransparencySequenceAndSignMaintenance,
  runTransparencyWitnessMaintenance,
} from "./maintenance";

describe("transparency maintenance service facades", () => {
  test("scoped idle maintenance sweeps succeed cleanly when no matching logs exist", async () => {
    const runtime = getDefaultApiServiceRuntime();
    const missingLogId = `transparency.tearleads.com/v1/test/absent-${crypto.randomUUID()}`;

    expect(
      await runTransparencySequenceAndSignMaintenance(runtime, {
        env: {},
        logIds: [missingLogId],
      }),
    ).toEqual({
      failed: 0,
      logsExamined: 0,
      quarantinedLeaves: 0,
      sequencedLeaves: 0,
      signedLogs: 0,
    });

    expect(
      await runTransparencyWitnessMaintenance(runtime, {
        env: {},
        logIds: [missingLogId],
      }),
    ).toEqual({
      failed: 0,
      logsExamined: 0,
      quietLogRefreshes: 0,
      skippedPqOnly: 0,
      witnessedLogs: 0,
    });
  });
});
