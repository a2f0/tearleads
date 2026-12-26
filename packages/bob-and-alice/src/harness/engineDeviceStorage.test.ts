import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DirectEngineHost } from "@tearleads/client-sdk";
import { NATIVE_LIBRARY_PATH_ENV } from "@tearleads/core/native";
import { readDeviceRows, readSecurityIncidentsFromDb } from "./engineDeviceDb";
import {
  createNativeDeviceBacking,
  createNativeMemoryDeviceBacking,
} from "./engineDeviceNativeStorage";
import {
  createDeviceStorage,
  engineHostForNewDevices,
  keepPersistentDeviceBacking,
  keepWasmEngineHost,
  persistentBackingForNewDevices,
} from "./engineDeviceStorage";
import { type DeviceSql, DeviceStorageClosedError } from "./engineDeviceTypes";
import { DeviceTransport } from "./transport";

const INCIDENT = {
  code: "rollback",
  evidenceHashes: {},
  objectId: "document-1",
  objectKind: "document",
  operation: "engine wrote this",
  organizationId: null,
  trustDomain: "https://api.example.test",
} as const;

function incidentOperations(sql: DeviceSql): unknown[] {
  return sql
    .all('SELECT "operation" FROM "security_incidents" ORDER BY "rowid"')
    .map(({ operation }) => operation);
}

function identity(label: string) {
  return {
    blobKey: crypto.getRandomValues(new Uint8Array(32)),
    databaseId: `${label}-${crypto.randomUUID()}`,
    runtimePeerSeed: crypto.randomUUID(),
  };
}

/**
 * What every scenario relies on from the storage a new device gets, on the
 * engine host the file now running opens its devices on.
 */
async function expectSharedRowsAndRestart(
  engineHost: "native" | "wasm",
  persistent = false,
) {
  expect(engineHostForNewDevices()).toBe(engineHost);
  const storage = createDeviceStorage(
    "http://127.0.0.1:1",
    `${engineHost}-install`,
    (upstream) => new DeviceTransport(upstream),
    undefined,
    false,
    persistent,
  );
  const hosts: DirectEngineHost[] = [];
  const openHost = async () => {
    const host = await storage.openEngineHost();
    hosts.push(host);
    return host;
  };
  try {
    expect(storage.engineHost).toBe(engineHost);
    expect(storage.persistent).toBe(true);
    const first = await openHost();
    first.migrateSchema();
    expect(incidentOperations(storage.sql)).toEqual([]);

    // The harness reads what the engine wrote.
    first.recordSecurityIncident(INCIDENT);
    expect(incidentOperations(storage.sql)).toEqual(["engine wrote this"]);

    // The engine reads what the harness forged, bound values included.
    storage.sql.run('UPDATE "security_incidents" SET "operation" = ?', [
      "harness forged this",
    ]);
    expect(first.listSecurityIncidents().map((row) => row.operation)).toEqual([
      "harness forged this",
    ]);

    // A restart closes the engine and reopens it over what the install kept.
    first.writeBlob("blob-1", new Uint8Array([1, 2, 3]));
    first.close?.();
    const second = await openHost();
    second.migrateSchema();
    expect(second.listSecurityIncidents().map((row) => row.operation)).toEqual([
      "harness forged this",
    ]);
    expect(second.readBlob("blob-1")).toEqual(new Uint8Array([1, 2, 3]));
    expect(incidentOperations(storage.sql)).toEqual(["harness forged this"]);

    // A disposed device's storage closes at once: nothing reads it or opens
    // an engine over it again, whatever its engine is still doing.
    storage.close();
    expect(() => incidentOperations(storage.sql)).toThrow(
      DeviceStorageClosedError,
    );
    await expect(storage.openEngineHost()).rejects.toThrow(
      DeviceStorageClosedError,
    );
  } finally {
    for (const host of hosts) host.close?.();
    storage.transport.dispose();
    storage.destroy();
  }
}

test("a device's storage defaults to in-memory tearleads-native", async () => {
  expect(engineHostForNewDevices()).toBe("native");
  expect(persistentBackingForNewDevices()).toBe(false);
  const storage = createDeviceStorage(
    "http://127.0.0.1:1",
    "native-memory-install",
    (upstream) => new DeviceTransport(upstream),
  );
  let host: DirectEngineHost | null = null;
  try {
    expect(storage.engineHost).toBe("native");
    expect(storage.persistent).toBe(false);
    expect(storage.listSecurityIncidents?.()).toEqual([]);

    host = await storage.openEngineHost();
    host.migrateSchema();
    expect(storage.listSecurityIncidents?.()).toEqual([]);

    host.recordSecurityIncident({
      ...INCIDENT,
      detectedAt: "2026-01-01T00:00:01.000Z",
      lastDetectedAt: "2026-01-01T00:00:01.000Z",
      operation: "first incident",
    });
    host.recordSecurityIncident({
      ...INCIDENT,
      detectedAt: "2026-01-01T00:00:02.000Z",
      lastDetectedAt: "2026-01-01T00:00:02.000Z",
      operation: "second incident",
    });
    expect(
      storage.listSecurityIncidents?.().map((row) => row.operation),
    ).toEqual(["first incident", "second incident"]);

    expect(() => storage.sql.all("SELECT 1")).toThrow(
      "Direct SQL inspection is unavailable on in-memory device",
    );
    expect(() => storage.sql.run("SELECT 1")).toThrow(
      "Direct SQL inspection is unavailable on in-memory device",
    );
    await expect(storage.openEngineHost()).rejects.toThrow(
      "Cannot reopen in-memory device",
    );

    host.close?.();
    expect(storage.listSecurityIncidents?.()).toEqual([]);
    await expect(storage.openEngineHost()).rejects.toThrow(
      "Cannot reopen in-memory device",
    );

    storage.close();
    expect(storage.listSecurityIncidents?.()).toEqual([]);
    expect(() => storage.sql.all("SELECT 1")).toThrow(DeviceStorageClosedError);
    expect(() => storage.sql.run("SELECT 1")).toThrow(DeviceStorageClosedError);
    await expect(storage.openEngineHost()).rejects.toThrow(
      DeviceStorageClosedError,
    );
  } finally {
    host?.close?.();
    storage.transport.dispose();
    storage.destroy();
  }
});

test("a device can opt into persistent native storage explicitly", async () => {
  await expectSharedRowsAndRestart("native", true);
});

describe("a scenario file that keeps persistent native backing", () => {
  keepPersistentDeviceBacking("this test exercises the opt-in itself");

  test("opens its devices on persistent native vaults over harness SQL", async () => {
    expect(persistentBackingForNewDevices()).toBe(true);
    await expectSharedRowsAndRestart("native");
  });

  describe("a block inside it that opts in again", () => {
    keepPersistentDeviceBacking("this test exercises a nested opt-in");

    test("keeps persistent native backing", () => {
      expect(persistentBackingForNewDevices()).toBe(true);
    });
  });

  test("stays persistent after that block", () => {
    expect(persistentBackingForNewDevices()).toBe(true);
  });

  test("a reason is required", () => {
    expect(() => keepPersistentDeviceBacking(" ")).toThrow("needs the reason");
  });
});

test("the next file's devices are back on in-memory native backing", () => {
  expect(engineHostForNewDevices()).toBe("native");
  expect(persistentBackingForNewDevices()).toBe(false);
});

test("a failed read fails the scenario unless the storage is closed", async () => {
  const backing = createNativeDeviceBacking(identity("reads"));
  let host: DirectEngineHost | null = null;
  try {
    host = await backing.openEngineHost();
    host.migrateSchema();
    host.recordSecurityIncident(INCIDENT);
    expect(readSecurityIncidentsFromDb(backing.sql)).toHaveLength(1);
    expect(() =>
      readDeviceRows(backing.sql, 'SELECT * FROM "no_such_table"'),
    ).toThrow("no such table");

    // No engine holds the database: a restart's gap reads as empty.
    host.close?.();
    expect(readSecurityIncidentsFromDb(backing.sql)).toEqual([]);
    backing.close();
    expect(readSecurityIncidentsFromDb(backing.sql)).toEqual([]);
  } finally {
    host?.close?.();
    backing.destroy();
  }
});

test("a native install keeps an encrypted vault of its own and removes it", async () => {
  const one = createNativeDeviceBacking(identity("one"));
  const two = createNativeDeviceBacking(identity("two"));
  let host: DirectEngineHost | null = null;
  try {
    expect(one.directory).not.toBe(two.directory);
    host = await one.openEngineHost();
    host.migrateSchema();
    host.recordSecurityIncident(INCIDENT);

    // Nothing of the vault is readable without the install's key.
    const file = Bun.file(`${one.directory}/vault.db`);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const text = new TextDecoder("latin1").decode(bytes);
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(text.includes("SQLite format 3")).toBe(false);
    expect(text.includes("security_incidents")).toBe(false);

    // Once the engine has closed, the harness's attachment reads nothing.
    expect(incidentOperations(one.sql)).toEqual(["engine wrote this"]);
    host.close?.();
    expect(() => incidentOperations(one.sql)).toThrow(DeviceStorageClosedError);
  } finally {
    host?.close?.();
    one.destroy();
    two.destroy();
  }
  expect(existsSync(one.directory)).toBe(false);
  expect(existsSync(two.directory)).toBe(false);
  expect(() => one.sql.all("SELECT 1")).toThrow(DeviceStorageClosedError);
});

/** Opens and destroys one native install in a process of its own. */
function openInstallInAnotherProcess(env: Record<string, string> = {}) {
  const probe = `
    import { createNativeDeviceBacking } from ${JSON.stringify(
      fileURLToPath(new URL("./engineDeviceNativeStorage.ts", import.meta.url)),
    )};
    const backing = createNativeDeviceBacking({
      blobKey: new Uint8Array(32),
      databaseId: "another-process",
      runtimePeerSeed: "seed",
    });
    try {
      (await backing.openEngineHost()).close?.();
      console.log("opened");
    } catch (error) {
      console.log("refused: " + (error instanceof Error ? error.message : error));
    } finally {
      backing.destroy();
    }
  `;
  const result = Bun.spawnSync([process.execPath, "-e", probe], {
    env: { ...process.env, ...env },
  });
  return { output: result.stdout.toString(), pid: result.pid };
}

test("a missing native library fails the open instead of falling back", () => {
  const { output } = openInstallInAnotherProcess({
    [NATIVE_LIBRARY_PATH_ENV]: "/nonexistent/libtearleads_native",
  });
  expect(output).toContain("refused: Native Tearleads library not found");
  expect(output).not.toContain("opened");
});

test("the next process removes the vaults of processes that are gone", () => {
  const root = realpathSync(tmpdir());
  const gone = openInstallInAnotherProcess();
  expect(gone.output).toContain("opened");
  const stale = join(root, `tearleads-bob-and-alice-${gone.pid}-stale`);
  const live = join(root, `tearleads-bob-and-alice-${process.pid}-live`);
  mkdirSync(stale);
  mkdirSync(live);
  try {
    expect(openInstallInAnotherProcess().output).toContain("opened");
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(live)).toBe(true);
  } finally {
    rmSync(stale, { force: true, recursive: true });
    rmSync(live, { force: true, recursive: true });
  }
});

describe("a scenario file that keeps the WASM engine host", () => {
  keepWasmEngineHost("this test exercises the opt-in itself");

  test("opens its devices on WASM over the same harness SQL", async () => {
    await expectSharedRowsAndRestart("wasm");
  });

  describe("a block inside it that opts in again", () => {
    keepWasmEngineHost("this test exercises a nested opt-in");

    test("runs on WASM", () => {
      expect(engineHostForNewDevices()).toBe("wasm");
    });
  });

  test("stays on WASM after that block", () => {
    expect(engineHostForNewDevices()).toBe("wasm");
  });

  test("a reason is required", () => {
    expect(() => keepWasmEngineHost(" ")).toThrow("needs the reason");
  });

  test("rejects fastLaneBackoff on the WASM host", () => {
    expect(() =>
      createDeviceStorage(
        "http://127.0.0.1:1",
        "wasm-backoff",
        (origin) => new DeviceTransport(origin, "wasm-backoff"),
        undefined,
        true,
      ),
    ).toThrow("fastLaneBackoff requires the native engine host");
  });

  test("rejects fastKeyRotation on the WASM host", () => {
    expect(() =>
      createDeviceStorage(
        "http://127.0.0.1:1",
        "wasm-key-rotation",
        (origin) => new DeviceTransport(origin, "wasm-key-rotation"),
        undefined,
        false,
        false,
        true,
      ),
    ).toThrow("fastKeyRotation requires the native engine host");
  });
});

test("the next file's devices are back on native", () => {
  expect(engineHostForNewDevices()).toBe("native");
});

test("in-memory native backing opens and closes with fastLaneBackoff and fastKeyRotation", async () => {
  const backing = createNativeMemoryDeviceBacking(
    {
      blobKey: new Uint8Array(32),
      databaseId: "fast-backoff-memory",
      runtimePeerSeed: "seed",
    },
    { fastKeyRotation: true, fastLaneBackoff: true },
  );
  let host: DirectEngineHost | null = null;
  try {
    host = await backing.openEngineHost();
    host.migrateSchema();
  } finally {
    host?.close?.();
    backing.destroy();
  }
});

test("native backing opens, closes, and reopens with fastLaneBackoff", async () => {
  const backing = createNativeDeviceBacking(
    {
      blobKey: new Uint8Array(32),
      databaseId: "fast-backoff-reopen",
      runtimePeerSeed: "seed",
    },
    { fastLaneBackoff: true },
  );
  try {
    const first = await backing.openEngineHost();
    first.close?.();
    const second = await backing.openEngineHost();
    second.close?.();
  } finally {
    backing.destroy();
  }
});
