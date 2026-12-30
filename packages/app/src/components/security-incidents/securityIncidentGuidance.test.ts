import { expect, test } from "bun:test";
import { KEYING_VERIFICATION_CODES } from "@tearleads/crypto";
import {
  getMostUrgentSecurityIncident,
  getSecurityIncidentGuidance,
  getSecurityIncidentRecoveryGuidance,
  listSecurityIncidentRecoveries,
  securityIncidentsStartOver,
  WRONG_KEYS_GUIDANCE,
} from "./securityIncidentGuidance";

const operation = "sync";

test("restore symptoms point at purging the device; other failures at a server repair", () => {
  const restoreCodes = KEYING_VERIFICATION_CODES.filter(
    (code) =>
      getSecurityIncidentGuidance({ code, operation }).recovery === "restore",
  );
  // The disaster recovery doc names exactly these as what an honest restore
  // looks like to a device that verified the later state.
  expect(restoreCodes).toEqual(["equivocation", "rollback"]);
  expect(
    getSecurityIncidentGuidance({
      code: "unrecognized_verification_code",
      operation,
    }).recovery,
  ).toBe("update");
});

test("a false organization that was accepted is not called refused", () => {
  const accepted = {
    code: "object_mismatch",
    operation: "organization.accepted",
  } as const;
  const refused = { code: "object_mismatch", operation } as const;
  expect(getSecurityIncidentGuidance(refused).recovery).toBe("report");
  expect(getSecurityIncidentGuidance(accepted).recovery).toBe("disclosed");
  // No repair of the server ends this one, so it says how to start over.
  const undecided = { ...accepted, operation: "organization.undecided" };
  const guidance = getSecurityIncidentGuidance(undecided);
  expect(guidance.recovery).toBe("disclosed");
  expect(guidance.explanation).toContain("recovery key");
  expect(securityIncidentsStartOver("disclosed", [accepted])).toBe(false);
  expect(securityIncidentsStartOver("disclosed", [accepted, undecided])).toBe(
    true,
  );
  expect(securityIncidentsStartOver("report", [refused, undecided])).toBe(
    false,
  );
  expect(
    getMostUrgentSecurityIncident([
      { code: "rollback", operation },
      refused,
      accepted,
    ]),
  ).toBe(accepted);
});

test("a backup that contradicts the server does not ask to start over", () => {
  for (const code of ["rollback", "equivocation", "object_mismatch"] as const) {
    const incident = { code, operation: "backup.checkpoint" };
    const guidance = getSecurityIncidentGuidance(incident);
    expect(guidance.recovery).toBe("followed");
    expect(guidance.explanation).toContain("backup that was restored");
    expect(securityIncidentsStartOver("followed", [incident])).toBe(false);
    expect(
      listSecurityIncidentRecoveries([
        { code: "hash_mismatch", operation },
        incident,
        { code: "rollback", operation },
      ]),
    ).toEqual(["restore", "followed", "report"]);
  }
});

test("a refused deletion says that the copy stays, whatever its code", () => {
  for (const code of ["object_mismatch", "equivocation"] as const) {
    const guidance = getSecurityIncidentGuidance({
      code,
      operation: "document.deletion",
    });
    expect(guidance.recovery).toBe("report");
    expect(guidance.explanation).toContain("keeps its copy");
  }
});

test("a refused deletion of a folder names the change that was stopped", () => {
  for (const code of ["object_mismatch", "rollback"] as const) {
    const guidance = getSecurityIncidentGuidance({
      code,
      operation: "container.deletion.verify",
    });
    expect(guidance.recovery).toBe("report");
    expect(guidance.explanation).toContain("folder");
    expect(guidance.explanation).toContain("was not made");
  }
});

test("a folder that the founder did not make is named as that", () => {
  const guidance = getSecurityIncidentGuidance({
    code: "signer_mismatch",
    operation: "organization.founder",
  });
  expect(guidance.recovery).toBe("report");
  expect(guidance.title).toBe("Folder not from this organization");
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
    listSecurityIncidentRecoveries([
      { code: "rollback", operation },
      wrongly,
      { code: "object_mismatch", operation: "organization.accepted" },
    ]),
  ).toEqual(["disclosed", "copy", "restore"]);
});

test("a false group says how to start over", () => {
  const code = "unauthorized";
  expect(getSecurityIncidentGuidance({ code, operation }).recovery).toBe(
    "report",
  );
  const guidance = getSecurityIncidentGuidance({
    code,
    operation: "group.accepted",
  });
  expect(guidance.recovery).toBe("disclosed");
  for (const step of ["copy", "Identity Manager", "recovery key"]) {
    expect(guidance.explanation).toContain(step);
  }
});

test("refused keys are named as that, and only for a person", () => {
  const refused = {
    code: "object_mismatch",
    objectKind: "user",
    operation: "principal.group.rotate",
  } as const;
  for (const known of [
    refused,
    { ...refused, operation: "container.recipient.verify" },
    { ...refused, operation: "organization.group.add_user" },
  ]) {
    const guidance = getSecurityIncidentGuidance(known);
    expect(guidance.title).toBe("Person's keys refused");
    expect(guidance.recovery).toBe("report");
  }
  for (const other of [
    { ...refused, objectKind: "principal" } as const,
    { ...refused, operation },
  ]) {
    expect(getSecurityIncidentGuidance(other).title).toBe("Wrong object");
  }
  // An older state of the person's devices has other causes and another way out.
  expect(
    getSecurityIncidentGuidance({ ...refused, code: "rollback" }).recovery,
  ).toBe("restore");
});

test("a repair of the server is not said to help against wrong keys", () => {
  expect(getSecurityIncidentRecoveryGuidance("report").description).toContain(
    "continues on its own, unless it remembers wrong keys for somebody",
  );
  // In this order: without the recovery key, the second step locks the user out.
  const steps = [
    "identity link",
    "verifying their link replaces them without deleting local data",
    "Have your recovery key at hand",
    "copy changes that have not been sent",
    "“Destroy Key Pair”",
    "restore this identity from your recovery key",
    "Do not restore a backup made on this device",
    "remove this device's old entry",
  ].map((step) => WRONG_KEYS_GUIDANCE.description.indexOf(step));
  expect(steps).not.toContain(-1);
  expect(steps).toEqual([...steps].sort((left, right) => left - right));
});

test("content-key rewinds recover forward without asking to start over", () => {
  const incident = {
    code: "rollback" as const,
    objectKind: "document" as const,
    operation: "document.content_key_rewind",
  };
  const guidance = getSecurityIncidentGuidance(incident);
  expect(guidance.title).toBe("Document key epoch rewound");
  expect(guidance.recovery).toBe("recovered");
  expect(securityIncidentsStartOver("recovered", [incident])).toBe(false);
  expect(getSecurityIncidentRecoveryGuidance("recovered").title).toBe(
    "Server key epoch went backwards",
  );
  expect(
    getSecurityIncidentRecoveryGuidance("recovered").description,
  ).not.toContain("backup file");
  expect(
    listSecurityIncidentRecoveries([incident, { code: "rollback", operation }]),
  ).toEqual(["restore", "recovered"]);
});

test("recoveries are listed once each, most urgent first", () => {
  expect(
    listSecurityIncidentRecoveries([
      { code: "unrecognized_verification_code", operation },
      { code: "hash_mismatch", operation },
      { code: "rollback", operation },
      { code: "invalid_shape", operation },
      { code: "equivocation", operation },
    ]),
  ).toEqual(["restore", "report", "update"]);
  expect(listSecurityIncidentRecoveries([])).toEqual([]);
});

test("engine-recorded transparency incidents provide tailored rollback, equivocation, and proof refusal guidance", () => {
  const logEvidence = { logId: "transparency.tearleads.com/v1/prod" };
  const cases = [
    [
      {
        code: "rollback" as const,
        evidenceHashes: logEvidence,
        objectKind: "unknown" as const,
        operation: "sync.user_identity",
      },
      "Transparency log went backwards",
      "restore",
    ],
    [
      {
        code: "equivocation" as const,
        evidenceHashes: logEvidence,
        objectKind: "unknown" as const,
        operation: "auth.user_identity",
      },
      "Conflicting transparency log history",
      "restore",
    ],
    [
      {
        code: "rollback" as const,
        evidenceHashes: logEvidence,
        objectKind: "unknown" as const,
        operation: "organization.group.rotate",
      },
      "Transparency log went backwards",
      "restore",
    ],
    [
      {
        code: "hash_mismatch" as const,
        objectKind: "unknown" as const,
        operation: "sync.policy",
      },
      "Transparency proof refused",
      "report",
    ],
    [
      {
        code: "rollback" as const,
        objectKind: "document" as const,
        operation: "sync.documents",
      },
      "Rollback",
      "restore",
    ],
  ] as const;

  for (const [incident, title, recovery] of cases) {
    const guidance = getSecurityIncidentGuidance(incident);
    expect(guidance.title).toBe(title);
    expect(guidance.recovery).toBe(recovery);
  }
});
