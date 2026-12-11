import { expect, test } from "bun:test";
import {
  type KeyingVerificationCode,
  KeyingVerificationError,
} from "@tearleads/crypto";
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

/** Runs `beforeInsert` ahead of every incident insert the executor sees. */
function interceptInserts(
  execSql: ExecSql,
  beforeInsert: () => Promise<void> | void,
): ExecSql {
  async function intercepted(
    sql: string,
    bind?: SqlBind,
    options?: { rowMode?: SqlRowMode },
  ): Promise<Array<SqlRow | SqlArrayRow>> {
    if (sql.toLowerCase().includes('insert into "security_incidents"')) {
      await beforeInsert();
    }
    return execSql(sql, bind, options);
  }
  return intercepted as ExecSql;
}

/** A barrier an insert waits at, which reports when the insert reached it. */
function createInsertGate() {
  let markReached: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    markReached = resolve;
  });
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    async pass(): Promise<void> {
      markReached();
      await released;
    },
    reached,
    release,
  };
}

function incident(code: KeyingVerificationCode): KeyingVerificationError {
  return new KeyingVerificationError(code, "detail");
}

function context(objectId: string): SecurityIncidentContext {
  return { objectId, objectKind: "document", operation: "document.sync" };
}

function createService(database: Database, logged: string[] = []) {
  const service = createSecurityIncidentService({
    database,
    logError: (message) => logged.push(String(message)),
    trustDomain: null,
  });
  const announced: string[] = [];
  const unsubscribe = service.incidents.subscribe((recorded) =>
    announced.push(recorded.objectId ?? ""),
  );
  return {
    announced,
    dispose() {
      unsubscribe();
      service.dispose();
    },
    async listedObjectIds() {
      // list() flushes the buffer before it reads.
      const listed = await service.incidents.list();
      return listed?.map((recorded) => recorded.objectId) ?? null;
    },
    service,
  };
}

test("retiring a scope drops what it buffered and keeps recording", async () => {
  const { close, execSql } = await createTestExecSql(
    "security-incidents-retire-scope",
  );
  let failInserts = true;
  const sink = createService(
    new Database({
      execSql: interceptInserts(execSql, () => {
        if (failInserts) throw new Error("disk I/O error");
      }),
      status: "ready",
    }),
  );

  try {
    expect(
      await sink.service.incidents.record(
        incident("rollback"),
        context("old-identity-document"),
      ),
    ).toBe("buffered");

    sink.service.retireScope();
    failInserts = false;
    expect(await sink.listedObjectIds()).toEqual([]);

    expect(
      await sink.service.incidents.record(
        incident("equivocation"),
        context("new-identity-document"),
      ),
    ).toBe("recorded");
    expect(sink.announced).toEqual(["new-identity-document"]);
    expect(await sink.listedObjectIds()).toEqual(["new-identity-document"]);
  } finally {
    sink.dispose();
    close();
  }
});

test("after a retire, nothing reported before the next database opens reaches it", async () => {
  const previous = await createTestExecSql("security-incidents-previous");
  const next = await createTestExecSql("security-incidents-next");
  const database = new Database({ execSql: previous.execSql, status: "ready" });
  const logged: string[] = [];
  const sink = createService(database, logged);

  try {
    // The app retires the scope and then closes the previous identity's
    // database; work that identity started can still report in between.
    sink.service.retireScope();
    database.clear();
    expect(
      await sink.service.incidents.record(
        incident("rollback"),
        context("previous-identity-document"),
      ),
    ).toBe("failed");
    expect(logged).toEqual([
      "Security incident was dropped because no database is open for its identity",
    ]);

    database.configure({ execSql: next.execSql, status: "ready" });
    expect(await sink.listedObjectIds()).toEqual([]);

    // The next identity's database makes the sink active again, so it buffers
    // while that database is briefly unavailable.
    database.clear();
    expect(
      await sink.service.incidents.record(
        incident("equivocation"),
        context("next-identity-document"),
      ),
    ).toBe("buffered");
    database.configure({ execSql: next.execSql, status: "ready" });
    expect(await sink.listedObjectIds()).toEqual(["next-identity-document"]);
    expect(sink.announced).toEqual(["next-identity-document"]);
  } finally {
    sink.dispose();
    previous.close();
    next.close();
  }
});

test("a retire during a buffered flush drops the rest of that flush", async () => {
  const { close, execSql } = await createTestExecSql(
    "security-incidents-retire-mid-flush",
  );
  const gate = createInsertGate();
  let inserts = 0;
  const gatedExecSql = interceptInserts(execSql, async () => {
    inserts += 1;
    if (inserts === 1) await gate.pass();
  });
  const database = new Database();
  const sink = createService(database);

  try {
    // Reported before the database opens, as at startup.
    for (const objectId of ["first-buffered", "second-buffered"]) {
      expect(
        await sink.service.incidents.record(
          incident("rollback"),
          context(objectId),
        ),
      ).toBe("buffered");
    }
    database.configure({ execSql: gatedExecSql, status: "ready" });
    await gate.reached;
    // Started while the flush is in flight, list() waits for that flush.
    const listing = sink.listedObjectIds();
    sink.service.retireScope();
    gate.release();

    expect(await listing).toEqual(["first-buffered"]);
    expect(inserts).toBe(1);
    expect(sink.announced).toEqual([]);
  } finally {
    gate.release();
    sink.dispose();
    close();
  }
});

for (const outcome of ["fails", "succeeds"] as const) {
  test(`an append in flight across a retire that then ${outcome} reaches neither the next database nor a listener`, async () => {
    const previous = await createTestExecSql(
      `security-incidents-in-flight-previous-${outcome}`,
    );
    const next = await createTestExecSql(
      `security-incidents-in-flight-next-${outcome}`,
    );
    const gate = createInsertGate();
    let inserts = 0;
    const database = new Database({
      execSql: interceptInserts(previous.execSql, async () => {
        inserts += 1;
        await gate.pass();
        if (outcome === "fails") throw new Error("disk I/O error");
      }),
      status: "ready",
    });
    const sink = createService(database);

    try {
      const recording = sink.service.incidents.record(
        incident("rollback"),
        context("previous-identity-document"),
      );
      await gate.reached;
      // The next identity's database opens before the old write settles.
      sink.service.retireScope();
      database.configure({ execSql: next.execSql, status: "ready" });
      gate.release();

      expect(await recording).toBe(outcome === "fails" ? "failed" : "recorded");
      // A buffered incident would be written by the flush list() runs.
      expect(await sink.listedObjectIds()).toEqual([]);
      expect(inserts).toBe(1);
      expect(sink.announced).toEqual([]);
    } finally {
      gate.release();
      sink.dispose();
      previous.close();
      next.close();
    }
  });
}
