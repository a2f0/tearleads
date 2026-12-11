import type {
  SQLiteRuntime,
  SQLiteWorkerClient,
  SqlArrayRow,
  SqlRow,
  SqlRowValue,
} from "@tearleads/client-sdk/sqlite";
import { ELECTROBUN_NATIVE_SQLITE_PATH } from "../nativeBridgeProtocol";
import {
  type ActiveNativeSqliteClientSlot,
  type NativeSqliteRuntimeState,
  transitionNativeSqliteRuntimeState,
} from "./electrobunNativeSqliteRuntimeState";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

function isSqlRowValue(value: unknown): value is SqlRowValue {
  return (
    value === null || typeof value === "string" || typeof value === "number"
  );
}

function parseSqlArrayRow(entry: unknown): SqlArrayRow {
  if (!Array.isArray(entry)) {
    throw new Error("Native SQLite bridge returned a malformed array row.");
  }
  const row: SqlArrayRow = [];
  for (const cell of entry) {
    if (!isSqlRowValue(cell)) {
      throw new Error("Native SQLite bridge returned an unsupported cell.");
    }
    row.push(cell);
  }
  return row;
}

function parseSqlObjectRow(entry: unknown): SqlRow {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw new Error("Native SQLite bridge returned a malformed object row.");
  }
  const row: SqlRow = {};
  for (const [key, cell] of Object.entries(entry)) {
    if (!isSqlRowValue(cell)) {
      throw new Error("Native SQLite bridge returned an unsupported cell.");
    }
    row[key] = cell;
  }
  return row;
}

function assertOkResponse(value: unknown): object {
  if (typeof value !== "object" || value === null) {
    throw new Error("Native SQLite bridge returned a malformed response.");
  }
  const ok = Reflect.get(value, "ok");
  if (ok === true) {
    return value;
  }
  const message = Reflect.get(value, "message");
  throw new Error(
    typeof message === "string" && message.length > 0
      ? message
      : "Native SQLite request failed.",
  );
}

function parseRows(
  response: object,
  rowMode: "object" | "array",
): Array<SqlRow | SqlArrayRow> {
  const rows = Reflect.get(response, "rows");
  if (!Array.isArray(rows)) {
    throw new Error("Native SQLite bridge returned non-array rows.");
  }
  return rowMode === "array"
    ? rows.map(parseSqlArrayRow)
    : rows.map(parseSqlObjectRow);
}

function createNativeSqliteClientSlot(
  bridge: ElectrobunNativeBridgeClient,
): ActiveNativeSqliteClientSlot {
  const id: string = crypto.randomUUID();
  let status: "open" | "destroyed" = "open";

  async function callBridge(
    method: string,
    params?: unknown,
    keepalive?: boolean,
  ): Promise<object> {
    if (status === "destroyed") {
      throw new Error("Database worker client has been destroyed.");
    }
    const raw = await bridge.postJson(
      ELECTROBUN_NATIVE_SQLITE_PATH,
      {
        connectionId: id,
        method,
        ...(params !== undefined ? { params } : {}),
      },
      keepalive ? { keepalive: true } : undefined,
    );
    return assertOkResponse(raw);
  }

  const client: SQLiteWorkerClient = {
    async close() {
      await callBridge("close");
      return { ok: true };
    },
    async delete(current) {
      if (current) {
        await callBridge("prepareDelete");
        if (!current()) {
          await callBridge("close");
          return { ok: true };
        }
      }
      await callBridge("delete");
      return { ok: true };
    },
    destroy() {
      status = "destroyed";
    },
    async exec(options) {
      const response = await callBridge("exec", options);
      return {
        ok: true,
        rows: parseRows(response, options.rowMode ?? "object"),
      };
    },
    async init(options) {
      await callBridge("init", options);
      return { ok: true };
    },
    async ping() {
      await callBridge("ping");
      return { message: "pong", ok: true };
    },
    async wipeStorage() {
      await callBridge("wipeStorage");
      return { ok: true };
    },
  };

  return {
    client,
    async closeBestEffort(keepalive: boolean) {
      try {
        await bridge.postJson(
          ELECTROBUN_NATIVE_SQLITE_PATH,
          { connectionId: id, method: "close" },
          keepalive ? { keepalive: true } : undefined,
        );
      } catch {
        // Best-effort teardown during unmount or pagehide.
      }
    },
    id,
  };
}

/**
 * `SQLiteRuntime` backed directly by the Bun main process's native Rust
 * `SQLite3MultipleCiphers` database manager (zero browser Worker or SQLite WASM).
 */
export function createElectrobunNativeSQLiteRuntime(
  bridge: ElectrobunNativeBridgeClient,
): SQLiteRuntime {
  let state: NativeSqliteRuntimeState = {
    active: createNativeSqliteClientSlot(bridge),
    status: "active",
  };

  function retireSlot(
    slot: ActiveNativeSqliteClientSlot,
    keepalive: boolean,
  ): void {
    slot.client.destroy();
    void slot.closeBestEffort(keepalive);
  }

  return {
    get client() {
      return state.status === "active" ? state.active.client : state.lastClient;
    },
    async deleteData() {
      const { effect, nextState } = transitionNativeSqliteRuntimeState(state, {
        type: "delete",
      });
      state = nextState;
      if (effect.type !== "deleteAndRetire") {
        return;
      }
      try {
        await effect.slot.client.delete();
      } catch {
        // Best-effort wipe on logout, matching createDatabaseRuntime.
      } finally {
        effect.slot.client.destroy();
      }
    },
    destroy() {
      const { effect, nextState } = transitionNativeSqliteRuntimeState(state, {
        keepalive: false,
        type: "close",
      });
      state = nextState;
      if (effect.type === "retire") {
        retireSlot(effect.slot, effect.keepalive);
      }
    },
    get id() {
      return state.status === "active" ? state.active.id : state.lastId;
    },
    renewClient() {
      if (state.status !== "active") {
        return;
      }
      const { effect, nextState } = transitionNativeSqliteRuntimeState(state, {
        next: createNativeSqliteClientSlot(bridge),
        type: "renew",
      });
      state = nextState;
      if (effect.type === "retire") {
        retireSlot(effect.slot, effect.keepalive);
      }
    },
    terminateNow() {
      const { effect, nextState } = transitionNativeSqliteRuntimeState(state, {
        keepalive: true,
        type: "close",
      });
      state = nextState;
      if (effect.type === "retire") {
        retireSlot(effect.slot, effect.keepalive);
      }
    },
  };
}
