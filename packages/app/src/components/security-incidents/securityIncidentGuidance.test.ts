import { expect, test } from "bun:test";
import { KEYING_VERIFICATION_CODES } from "@tearleads/crypto";
import {
  getSecurityIncidentGuidance,
  listSecurityIncidentRecoveries,
} from "./securityIncidentGuidance";

test("restore symptoms point at purging the device; other failures at a server repair", () => {
  const restoreCodes = KEYING_VERIFICATION_CODES.filter(
    (code) => getSecurityIncidentGuidance(code).recovery === "restore",
  );
  // The disaster recovery doc names exactly these as what an honest restore
  // looks like to a device that verified the later state.
  expect(restoreCodes).toEqual(["equivocation", "rollback"]);
  expect(
    getSecurityIncidentGuidance("unrecognized_verification_code").recovery,
  ).toBe("update");
});

test("recoveries are listed once each, most urgent first", () => {
  expect(
    listSecurityIncidentRecoveries([
      { code: "unrecognized_verification_code" },
      { code: "hash_mismatch" },
      { code: "rollback" },
      { code: "invalid_shape" },
      { code: "equivocation" },
    ]),
  ).toEqual(["restore", "report", "update"]);
  expect(listSecurityIncidentRecoveries([])).toEqual([]);
});
