import { expect, test } from "bun:test";
import { KeyingVerificationError } from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import type { SecurityIncidentContext } from "../../data/shared/securityIncidents";
import type {
  ExecSql,
  SqlArrayRow,
  SqlBind,
  SqlRow,
  SqlRowMode,
} from "../../data/sqlite/sqlSchema";
import { Database } from "../runtime/database";
import { createSecurityIncidentService } from "./index";

test("record reports whether the incident reached durable storage", async () => {
  const { close, execSql } = await createTestExecSql(
    "security-incidents-record-status",
  );
  let failInserts = true;
  async function failingExecSql(
    sql: string,
    bind?: SqlBind,
    options?: { rowMode?: SqlRowMode },
  ): Promise<Array<SqlRow | SqlArrayRow>> {
    if (
      failInserts &&
      sql.toLowerCase().includes('insert into "security_incidents"')
    ) {
      throw new Error("disk I/O error");
    }
    return execSql(sql, bind, options);
  }
  const logMessages: Array<string | Error> = [];
  const service = createSecurityIncidentService({
    database: new Database({
      execSql: failingExecSql as ExecSql,
      status: "ready",
    }),
    logError: (message) => logMessages.push(message),
    trustDomain: null,
  });
  const context: SecurityIncidentContext = {
    objectId: "document-1",
    objectKind: "document",
    operation: "backup.restore",
  };

  try {
    const buffered = new KeyingVerificationError("equivocation", "secret");
    expect(await service.incidents.record(buffered, context)).toBe("buffered");
    expect(logMessages).toEqual(["Security incident could not be persisted"]);
    // The same error instance is not written twice; it keeps its status.
    expect(await service.incidents.record(buffered, context)).toBe("buffered");
    expect(logMessages).toHaveLength(1);

    failInserts = false;
    expect(
      await service.incidents.record(
        new KeyingVerificationError("equivocation", "secret"),
        { ...context, objectId: "document-2" },
      ),
    ).toBe("recorded");

    service.dispose();
    expect(
      await service.incidents.record(
        new KeyingVerificationError("equivocation", "secret"),
        { ...context, objectId: "document-3" },
      ),
    ).toBe("failed");
  } finally {
    service.dispose();
    await close();
  }
});

test("retiring a scope drops what it buffered and keeps recording for the next one", async () => {
  const { close, execSql } = await createTestExecSql(
    "security-incidents-retire-scope",
  );
  let insertAttempts = 0;
  let failInserts = true;
  async function countingExecSql(
    sql: string,
    bind?: SqlBind,
    options?: { rowMode?: SqlRowMode },
  ): Promise<Array<SqlRow | SqlArrayRow>> {
    if (sql.toLowerCase().includes('insert into "security_incidents"')) {
      insertAttempts += 1;
      if (failInserts) throw new Error("disk I/O error");
    }
    return execSql(sql, bind, options);
  }
  const announced: string[] = [];
  const service = createSecurityIncidentService({
    database: new Database({
      execSql: countingExecSql as ExecSql,
      status: "ready",
    }),
    logError: () => undefined,
    trustDomain: null,
  });
  const unsubscribe = service.incidents.subscribe((incident) =>
    announced.push(incident.objectId ?? ""),
  );
  const context: SecurityIncidentContext = {
    objectId: "old-identity-document",
    objectKind: "document",
    operation: "document.sync",
  };

  try {
    expect(
      await service.incidents.record(
        new KeyingVerificationError("rollback", "stale"),
        context,
      ),
    ).toBe("buffered");
    expect(insertAttempts).toBe(1);

    // The old identity's buffered incident and its retry go with its scope.
    service.retireScope();
    failInserts = false;
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(insertAttempts).toBe(1);

    expect(
      await service.incidents.record(
        new KeyingVerificationError("equivocation", "forked"),
        { ...context, objectId: "new-identity-document" },
      ),
    ).toBe("recorded");
    expect(announced).toEqual(["new-identity-document"]);
    expect(
      (await service.incidents.list())?.map((incident) => incident.objectId),
    ).toEqual(["new-identity-document"]);
  } finally {
    unsubscribe();
    service.dispose();
    await close();
  }
});

test("an append still in flight when its scope retires is neither buffered nor announced", async () => {
  const { close, execSql } = await createTestExecSql(
    "security-incidents-retire-in-flight",
  );
  let insertAttempts = 0;
  let markInsertStarted: (() => void) | undefined;
  const insertStarted = new Promise<void>((resolve) => {
    markInsertStarted = resolve;
  });
  let releaseInsert: (() => void) | undefined;
  const insertGate = new Promise<void>((resolve) => {
    releaseInsert = resolve;
  });
  async function gatedExecSql(
    sql: string,
    bind?: SqlBind,
    options?: { rowMode?: SqlRowMode },
  ): Promise<Array<SqlRow | SqlArrayRow>> {
    if (sql.toLowerCase().includes('insert into "security_incidents"')) {
      insertAttempts += 1;
      markInsertStarted?.();
      await insertGate;
      throw new Error("disk I/O error");
    }
    return execSql(sql, bind, options);
  }
  const announced: string[] = [];
  const service = createSecurityIncidentService({
    database: new Database({
      execSql: gatedExecSql as ExecSql,
      status: "ready",
    }),
    logError: () => undefined,
    trustDomain: null,
  });
  const unsubscribe = service.incidents.subscribe((incident) =>
    announced.push(incident.code),
  );

  try {
    const recording = service.incidents.record(
      new KeyingVerificationError("rollback", "stale"),
      {
        objectId: "old-identity-document",
        objectKind: "document",
        operation: "document.sync",
      },
    );
    await insertStarted;
    service.retireScope();
    releaseInsert?.();
    expect(await recording).toBe("failed");
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(insertAttempts).toBe(1);
    expect(announced).toEqual([]);
  } finally {
    releaseInsert?.();
    unsubscribe();
    service.dispose();
    await close();
  }
});
