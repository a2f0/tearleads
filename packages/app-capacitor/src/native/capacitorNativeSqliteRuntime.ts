import type {
  SQLiteRuntime,
  SQLiteWorkerClient,
  SqlArrayRow,
  SqlRow,
  SqlRowValue,
} from "@tearleads/client-sdk/sqlite";
import {
  type ActiveCapacitorNativeSqliteSlot,
  type CapacitorNativeSqliteRuntimeState,
  transitionCapacitorNativeSqliteRuntimeState,
} from "./capacitorNativeSqliteRuntimeState";
import {
  TearleadsEngine,
  type TearleadsEnginePlugin,
} from "./tearleadsEnginePlugin";

function isSqlRowValue(value: unknown): value is SqlRowValue {
  return (
    value === null || typeof value === "string" || typeof value === "number"
  );
}

function parseSqlArrayRow(entry: unknown): SqlArrayRow {
  if (!Array.isArray(entry)) {
    throw new Error("Native SQLite plugin returned a malformed array row.");
  }
  const row: SqlArrayRow = [];
  for (const cell of entry) {
    if (!isSqlRowValue(cell)) {
      throw new Error("Native SQLite plugin returned an unsupported cell.");
    }
    row.push(cell);
  }
  return row;
}

function parseSqlObjectRow(entry: unknown): SqlRow {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw new Error("Native SQLite plugin returned a malformed object row.");
  }
  const row: SqlRow = {};
  for (const [key, cell] of Object.entries(entry)) {
    if (!isSqlRowValue(cell)) {
      throw new Error("Native SQLite plugin returned an unsupported cell.");
    }
    row[key] = cell;
  }
  return row;
}

function parseRpcResponse(raw: unknown): object {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Native SQLite plugin returned a malformed envelope.");
  }
  const responseJson = Reflect.get(raw, "responseJson");
  if (typeof responseJson !== "string") {
    throw new Error("Native SQLite plugin omitted responseJson.");
  }
  const parsed: unknown = JSON.parse(responseJson);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Native SQLite plugin returned a malformed JSON response.");
  }
  const ok = Reflect.get(parsed, "ok");
  if (ok === true) {
    return parsed;
  }
  const message = Reflect.get(parsed, "message");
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
    throw new Error("Native SQLite plugin returned non-array rows.");
  }
  return rowMode === "array"
    ? rows.map(parseSqlArrayRow)
    : rows.map(parseSqlObjectRow);
}

function createCapacitorNativeSqliteSlot(
  plugin: TearleadsEnginePlugin,
): ActiveCapacitorNativeSqliteSlot {
  const id: string = crypto.randomUUID();
  let status: "open" | "destroyed" = "open";

  function assertOpen(): void {
    if (status === "destroyed") {
      throw new Error("Database worker client has been destroyed.");
    }
  }

  async function callPlugin(method: string, params?: unknown): Promise<object> {
    assertOpen();
    const raw = await plugin.sqliteRpc({
      connectionId: id,
      method,
      ...(params !== undefined ? { paramsJson: JSON.stringify(params) } : {}),
    });
    assertOpen();
    return parseRpcResponse(raw);
  }

  const client: SQLiteWorkerClient = {
    async close() {
      await callPlugin("close");
      return { ok: true };
    },
    async delete(current) {
      if (current) {
        await callPlugin("prepareDelete");
        if (!current()) {
          await callPlugin("close");
          return { ok: true };
        }
      }
      await callPlugin("delete");
      return { ok: true };
    },
    destroy() {
      status = "destroyed";
    },
    async exec(options) {
      const response = await callPlugin("exec", options);
      return {
        ok: true,
        rows: parseRows(response, options.rowMode ?? "object"),
      };
    },
    async init(options) {
      await callPlugin("init", options);
      return { ok: true };
    },
    async ping() {
      await callPlugin("ping");
      return { message: "pong", ok: true };
    },
    async wipeStorage() {
      await callPlugin("wipeStorage");
      return { ok: true };
    },
  };

  return {
    client,
    async closeBestEffort() {
      try {
        await plugin.sqliteRpc({ connectionId: id, method: "close" });
      } catch {
        // Best-effort teardown during unmount or pagehide.
      }
    },
    id,
  };
}

/**
 * `SQLiteRuntime` backed directly by the native Rust `SQLite3MultipleCiphers`
 * engine inside the Capacitor `TearleadsEngine` plugin (zero WebView worker or
 * SQLite WASM).
 */
export function createCapacitorNativeSQLiteRuntime(
  plugin: TearleadsEnginePlugin = TearleadsEngine,
): SQLiteRuntime {
  let state: CapacitorNativeSqliteRuntimeState = {
    active: createCapacitorNativeSqliteSlot(plugin),
    status: "active",
  };

  function retireSlot(slot: ActiveCapacitorNativeSqliteSlot): void {
    slot.client.destroy();
    void slot.closeBestEffort();
  }

  return {
    get client() {
      return state.status === "active" ? state.active.client : state.lastClient;
    },
    async deleteData() {
      const { effect, nextState } = transitionCapacitorNativeSqliteRuntimeState(
        state,
        { type: "delete" },
      );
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
      const { effect, nextState } = transitionCapacitorNativeSqliteRuntimeState(
        state,
        { type: "close" },
      );
      state = nextState;
      if (effect.type === "retire") {
        retireSlot(effect.slot);
      }
    },
    get id() {
      return state.status === "active" ? state.active.id : state.lastId;
    },
    renewClient() {
      if (state.status !== "active") {
        return;
      }
      const { effect, nextState } = transitionCapacitorNativeSqliteRuntimeState(
        state,
        { next: createCapacitorNativeSqliteSlot(plugin), type: "renew" },
      );
      state = nextState;
      if (effect.type === "retire") {
        retireSlot(effect.slot);
      }
    },
    terminateNow() {
      const { effect, nextState } = transitionCapacitorNativeSqliteRuntimeState(
        state,
        { type: "close" },
      );
      state = nextState;
      if (effect.type === "retire") {
        retireSlot(effect.slot);
      }
    },
  };
}
