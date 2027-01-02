import { expect, test } from "bun:test";
import { KeyingVerificationError } from "@tearleads/crypto";
import { createTestExecSql } from "../../../test/helpers/data/testExecSql";
import { Database } from "../runtime/database";
import { createSecurityIncidentService } from ".";

test("security incident identifiers are bounded before persistence", async () => {
  const { close, execSql } = await createTestExecSql(
    "security-incidents-bounded-identifiers",
  );
  const service = createSecurityIncidentService({
    database: new Database({ execSql, status: "ready" }),
    logError: () => undefined,
    trustDomain: null,
  });

  try {
    await service.report(
      new KeyingVerificationError("rollback", "stale head"),
      {
        objectId: "o".repeat(1_000),
        objectKind: "principal",
        operation: "operation.".repeat(100),
        organizationId: "g".repeat(1_000),
      },
    );

    const [incident] = (await service.incidents.list()) ?? [];
    expect(incident?.operation).toHaveLength(128);
    expect(incident?.objectId).toHaveLength(256);
    expect(incident?.organizationId).toHaveLength(256);
  } finally {
    service.dispose();
    await close();
  }
});

test("evidence truncation keeps code-unit-first keys on every locale", async () => {
  const { close, execSql } = await createTestExecSql(
    "security-incidents-evidence-truncation-order",
  );
  const service = createSecurityIncidentService({
    database: new Database({ execSql, status: "ready" }),
    logError: () => undefined,
    trustDomain: null,
  });

  try {
    // 32 lowercase keys plus one uppercase key: code-unit order puts "Z"
    // (0x5a) before "a" (0x61), locale collation would sort it last and the
    // truncation to 32 keys would drop it, changing the incident id by locale.
    const evidenceHashes: Record<string, string> = { Z: "z".repeat(64) };
    for (let index = 1; index <= 32; index += 1) {
      evidenceHashes[`a${String(index).padStart(2, "0")}`] = "h".repeat(64);
    }
    await service.report(
      new KeyingVerificationError("rollback", "stale head"),
      {
        evidenceHashes,
        objectId: "object",
        objectKind: "document",
        operation: "document.sync",
        organizationId: "org",
      },
    );

    const [incident] = (await service.incidents.list()) ?? [];
    const keys = Object.keys(incident?.evidenceHashes ?? {});
    expect(keys).toHaveLength(32);
    expect(keys).toContain("Z");
    expect(keys).not.toContain("a32");
  } finally {
    service.dispose();
    await close();
  }
});

test("a __proto__ evidence key survives reporting and reading back", async () => {
  const { close, execSql } = await createTestExecSql(
    "security-incidents-proto-evidence-key",
  );
  const service = createSecurityIncidentService({
    database: new Database({ execSql, status: "ready" }),
    logError: () => undefined,
    trustDomain: null,
  });

  try {
    const evidenceHashes = Object.fromEntries([
      ["__proto__", "p".repeat(64)],
      ["manifestHash", "m".repeat(64)],
    ]) as Record<string, string>;
    expect(Object.hasOwn(evidenceHashes, "__proto__")).toBe(true);
    await service.report(
      new KeyingVerificationError("rollback", "stale head"),
      {
        evidenceHashes,
        objectId: "object",
        objectKind: "document",
        operation: "document.sync",
        organizationId: "org",
      },
    );

    const [incident] = (await service.incidents.list()) ?? [];
    const listed = incident?.evidenceHashes ?? {};
    const { manifestHash } = listed;
    expect(Object.hasOwn(listed, "__proto__")).toBe(true);
    expect(manifestHash).toBe("m".repeat(64));
  } finally {
    service.dispose();
    await close();
  }
});

test("retiring scope during async incident id hashing drops the stale incident", async () => {
  const { close, execSql } = await createTestExecSql(
    "security-incidents-retire-during-hash",
  );
  const service = createSecurityIncidentService({
    database: new Database({ execSql, status: "ready" }),
    logError: () => undefined,
    trustDomain: "https://api.example.test",
  });

  try {
    const pending = service.incidents.record(
      new KeyingVerificationError("rollback", "stale head"),
      {
        objectId: "doc-1",
        objectKind: "document",
        operation: "document.sync",
        organizationId: "org-1",
      },
    );
    service.retireScope();

    expect(await pending).toBe("failed");
    expect(await service.incidents.list()).toEqual([]);
  } finally {
    service.dispose();
    await close();
  }
});

test("concurrent record calls for the same error deduplicate incident count and notifications", async () => {
  const { close, execSql } = await createTestExecSql(
    "security-incidents-concurrent-dedup",
  );
  const service = createSecurityIncidentService({
    database: new Database({ execSql, status: "ready" }),
    logError: () => undefined,
    trustDomain: "https://api.example.test",
  });
  const notifications: string[] = [];
  const unsubscribe = service.incidents.subscribe((incident) => {
    notifications.push(incident.id);
  });

  try {
    const sharedError = new KeyingVerificationError("rollback", "stale head");
    const statuses = await Promise.all([
      service.incidents.record(sharedError, {
        objectId: "doc-1",
        objectKind: "document",
        operation: "document.sync",
        organizationId: "org-1",
      }),
      service.incidents.record(sharedError, {
        objectId: "doc-1",
        objectKind: "document",
        operation: "document.sync",
        organizationId: "org-1",
      }),
      service.incidents.record(sharedError, {
        objectId: "doc-2",
        objectKind: "document",
        operation: "document.read",
        organizationId: "org-1",
      }),
    ]);

    expect(statuses).toEqual(["recorded", "recorded", "recorded"]);
    const incidents = (await service.incidents.list()) ?? [];
    expect(incidents).toHaveLength(1);
    expect(incidents[0]?.occurrenceCount).toBe(1);
    expect(notifications).toHaveLength(1);
  } finally {
    unsubscribe();
    service.dispose();
    await close();
  }
});
