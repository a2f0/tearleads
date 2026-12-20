import { expect, test } from "bun:test";
import { KEYING_VERIFICATION_CODES } from "@tearleads/crypto";
import {
  getSecurityIncidentGuidance,
  listSecurityIncidentRecoveries,
} from "./securityIncidentGuidance";

test("restore symptoms point at purging the device; other failures at a server repair", () => {
  const restoreCodes = KEYING_VERIFICATION_CODES.filter(
    (code) => getSecurityIncidentGuidance({ code }).recovery === "restore",
  );
  // The disaster recovery doc names exactly these as what an honest restore
  // looks like to a device that verified the later state.
  expect(restoreCodes).toEqual(["equivocation", "rollback"]);
  expect(
    getSecurityIncidentGuidance({ code: "unrecognized_verification_code" })
      .recovery,
  ).toBe("update");
});

test("a note tied to somebody else's document asks to be saved as a copy", () => {
  const wrongly = {
    code: "signer_mismatch",
    operation: "document.adoption.verify",
  } as const;
  const { explanation, recovery } = getSecurityIncidentGuidance(wrongly);
  expect(recovery).toBe("copy");
  expect(explanation).toContain("somebody else created");
  expect(explanation).toContain("your text is still here");
  expect(
    getSecurityIncidentGuidance({ ...wrongly, operation: "document.sync" })
      .recovery,
  ).toBe("report");
  expect(
    getSecurityIncidentGuidance({ ...wrongly, code: "hash_mismatch" }).recovery,
  ).toBe("report");
  expect(
    listSecurityIncidentRecoveries([{ code: "rollback" }, wrongly]),
  ).toEqual(["copy", "restore"]);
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
