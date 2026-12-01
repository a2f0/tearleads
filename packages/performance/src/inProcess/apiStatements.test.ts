import { expect, test } from "bun:test";
import type {
  DatabaseRequestScopeObserver,
  DatabaseStatementObserver,
} from "@tearleads/api-shared/statement-observer";
import { captureInProcessApiStatements } from "./apiStatements";

test("captures per-route statements, transactions, and pure read repeats until finished", () => {
  const statementObservers = new Set<DatabaseStatementObserver>();
  const scopeObservers = new Set<DatabaseRequestScopeObserver>();
  const capture = captureInProcessApiStatements(undefined, {
    observeStatements: (observer) => {
      statementObservers.add(observer);
      return () => statementObservers.delete(observer);
    },
    observeRequestScopes: (observer) => {
      scopeObservers.add(observer);
      return () => scopeObservers.delete(observer);
    },
  });
  const emitStatement = (
    sql: string,
    parameters: readonly unknown[],
    scope: object | undefined,
    transaction: object | undefined,
  ) => {
    for (const observer of statementObservers)
      observer({ sql, parameters, scope, transaction });
  };
  const emitScope = (
    scope: object,
    method: string,
    route: string,
    status: number,
  ) => {
    for (const observer of scopeObservers)
      observer({ scope, method, route, status });
  };

  const reqScope = {};
  const txScope = {};
  emitStatement(
    "SELECT id FROM containers WHERE id = $1 FOR SHARE",
    ["c-1"],
    reqScope,
    txScope,
  );
  emitStatement(
    "SELECT head_hash FROM access_manifest_heads WHERE container_id = $1",
    ["c-1"],
    reqScope,
    txScope,
  );
  emitStatement(
    "SELECT head_hash FROM access_manifest_heads WHERE container_id = $1",
    ["c-1"],
    reqScope,
    txScope,
  );
  emitScope(reqScope, "POST", "/documents/{documentId}/sync", 200);

  const summary = capture.finish();
  expect(statementObservers.size).toBe(0);
  expect(scopeObservers.size).toBe(0);
  emitStatement("SELECT 1", [], undefined, undefined);

  expect(summary.statements).toBe(3);
  expect(summary.txStatements).toBe(3);
  expect(summary.transactions).toBe(1);
  expect(summary.lockHoldStatements).toBe(2);
  expect(summary.sameKeyRepeats).toBe(1);
  expect(summary.pureReadRepeats).toBe(1);
  expect(summary.routes).toEqual([
    expect.objectContaining({
      route: "POST /documents/{documentId}/sync",
      requests: 1,
      statements: 3,
      txStatements: 3,
      lockHoldStatements: 2,
      pureReadRepeats: 1,
    }),
  ]);
  expect(capture.finish()).toBe(summary);
});

test("default observer source subscribes and unsubscribes cleanly", () => {
  const capture = captureInProcessApiStatements();
  expect(capture.finish()).toEqual({
    statements: 0,
    txStatements: 0,
    transactions: 0,
    lockHoldStatements: 0,
    sameKeyRepeats: 0,
    pureReadRepeats: 0,
    truncated: false,
    top: [],
    routes: [],
  });
});

test("sums all repeated queries beyond topLimit while slicing top", () => {
  const statementObservers = new Set<DatabaseStatementObserver>();
  const capture = captureInProcessApiStatements(
    { topLimit: 2 },
    {
      observeStatements: (observer) => {
        statementObservers.add(observer);
        return () => statementObservers.delete(observer);
      },
      observeRequestScopes: () => () => undefined,
    },
  );
  const txScope = {};
  for (let i = 0; i < 20; i += 1) {
    const sql = `SELECT col_${i} FROM table_${i} WHERE id = $1`;
    for (const observer of statementObservers) {
      observer({
        sql,
        parameters: [i],
        scope: undefined,
        transaction: txScope,
      });
      observer({
        sql,
        parameters: [i],
        scope: undefined,
        transaction: txScope,
      });
    }
  }
  const summary = capture.finish();
  expect(summary.top).toHaveLength(2);
  expect(summary.sameKeyRepeats).toBe(20);
  expect(summary.pureReadRepeats).toBe(20);
});
