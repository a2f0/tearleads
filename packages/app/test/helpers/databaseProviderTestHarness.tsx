import type { LocalKeyring, Tearleads } from "@tearleads/client-sdk";
import type { StoragePersistencePolicy } from "@tearleads/client-sdk/sqlite";
import { render } from "@testing-library/react";
import { useEffect } from "react";
import type { AppDiagnostics } from "../../src/host/AppDiagnostics";
import type { CreateSQLiteRuntimeFn } from "../../src/host/AppHostConfig";
import { createAppHostConfig } from "../../src/host/AppHostConfig";
import {
  DatabaseProvider,
  useDatabase,
} from "../../src/providers/db/DatabaseProvider";
import { AppHostConfigProvider } from "../../src/providers/host/AppHostConfigProvider";
import { LocalKeyringLockProvider } from "../../src/providers/local-keyring/LocalKeyringLockProvider";
import {
  LogProvider,
  useLogEntries,
} from "../../src/providers/logging/LogProvider";
import {
  TearleadsProvider,
  useTearleads,
} from "../../src/providers/sdk/TearleadsProvider";
import { SyncModeProvider } from "../../src/providers/sync-mode/SyncModeProvider";
import { createDeferred } from "./databaseRuntimeFactories";
import { createSharedMemoryLocalKeyringFactory } from "./sharedMemoryLocalKeyring";

type DatabaseControls = ReturnType<typeof useDatabase>;

class SilentWebSocket extends EventTarget {
  constructor(_url: string | URL) {
    super();
  }

  close() {}
}

function DatabaseProbe({
  onControls,
  onLogs,
  onTearleads,
}: {
  onControls: (controls: DatabaseControls) => void;
  onLogs: (messages: readonly string[]) => void;
  onTearleads: (tearleads: Tearleads) => void;
}) {
  const controls = useDatabase();
  const tearleads = useTearleads();
  const logEntries = useLogEntries();
  useEffect(() => {
    onControls(controls);
  }, [controls, onControls]);
  useEffect(() => {
    onTearleads(tearleads);
  }, [onTearleads, tearleads]);
  useEffect(() => {
    onLogs(logEntries.map((entry) => entry.message));
  }, [logEntries, onLogs]);

  return <div>sqlite worker: {controls.status}</div>;
}

export function renderDatabaseProvider(props: {
  readonly createLocalKeyring?: () => LocalKeyring;
  readonly createSQLiteRuntime: CreateSQLiteRuntimeFn;
  readonly diagnostics?: AppDiagnostics;
  readonly releaseDatabaseOnPageHide?: boolean;
  readonly reuseDatabaseWorker?: boolean;
  readonly storagePersistence?: StoragePersistencePolicy;
}) {
  const createLocalKeyring =
    props.createLocalKeyring ?? createSharedMemoryLocalKeyringFactory();
  const originalWebSocket = globalThis.WebSocket;
  const controlsReady = createDeferred();
  let controls: DatabaseControls | null = null;
  let tearleads: Tearleads | null = null;
  let logMessages: readonly string[] = [];
  const getControls = () => {
    if (!controls) {
      throw new Error("Database controls were not rendered.");
    }
    return controls;
  };
  const getTearleads = () => {
    if (!tearleads) {
      throw new Error("Tearleads instance was not rendered.");
    }
    return tearleads;
  };

  Reflect.set(globalThis, "WebSocket", SilentWebSocket);
  const view = render(
    <AppHostConfigProvider
      value={createAppHostConfig({
        apiBaseUrl: "http://localhost:3001",
        createLocalKeyring,
        createSQLiteRuntime: props.createSQLiteRuntime,
        releaseDatabaseOnPageHide: props.releaseDatabaseOnPageHide,
        reuseDatabaseWorker: props.reuseDatabaseWorker,
        storagePersistence: props.storagePersistence,
        wsUrl: "ws://localhost:3002",
      })}
    >
      <LocalKeyringLockProvider>
        <LogProvider diagnostics={props.diagnostics}>
          <SyncModeProvider>
            <TearleadsProvider>
              <DatabaseProvider>
                <DatabaseProbe
                  onControls={(nextControls) => {
                    controls = nextControls;
                    controlsReady.resolve();
                  }}
                  onLogs={(messages) => {
                    logMessages = messages;
                  }}
                  onTearleads={(nextTearleads) => {
                    tearleads = nextTearleads;
                  }}
                />
              </DatabaseProvider>
            </TearleadsProvider>
          </SyncModeProvider>
        </LogProvider>
      </LocalKeyringLockProvider>
    </AppHostConfigProvider>,
  );

  return {
    controlsReady: { promise: controlsReady.promise },
    getControls,
    getLogMessages: () => logMessages,
    getTearleads,
    unmount: () => {
      view.unmount();
      Reflect.set(globalThis, "WebSocket", originalWebSocket);
    },
  };
}
