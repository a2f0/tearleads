import { expect } from "bun:test";
import {
  createEngineRuntimeShell,
  type EngineClient,
  type Tearleads,
} from "@tearleads/client-sdk";
import { createEngineDocumentLinks } from "@tearleads/client-sdk/engine-workflows";
import {
  clearInMemoryTestEngineVaults,
  createInMemoryEngineClientFactory,
} from "./inMemoryEngineClientFactory";

const FOLDER_ID = "folder-note-vault";

type Dispatch = EngineClient["dispatch"];

/** The engine `client` with some of its methods replaced. */
export function engineWith(
  client: EngineClient,
  replaced: Partial<EngineClient>,
): EngineClient {
  return new Proxy(client, {
    get(target, key) {
      const value = Reflect.get(replaced, key) ?? Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The engine `client` behind a `dispatch` that a test can watch or extend. */
export function engineWithDispatch(
  client: EngineClient,
  wrap: (
    command: Parameters<Dispatch>[0],
    send: Dispatch,
  ) => ReturnType<Dispatch>,
): EngineClient {
  const send: Dispatch = (command) => client.dispatch(command);
  return engineWith(client, {
    dispatch: ((command: Parameters<Dispatch>[0]) =>
      wrap(command, send)) as Dispatch,
  });
}

/** One folder of notes on the real engine, which a test can close and reopen. */
export interface NoteVault {
  readonly client: EngineClient;
  readonly folderId: string;
  readonly tearleads: Tearleads;
  close(): Promise<void>;
  openNote(
    engine: EngineClient,
    localId: string,
    documentId?: string,
  ): ReturnType<typeof openNoteWith>;
  /** Closes the app and opens it again with the same database and files. */
  restart(): Promise<void>;
}

async function openNoteWith(
  engine: EngineClient,
  tearleads: Tearleads,
  localId: string,
  documentId: string | null,
) {
  const note = createEngineDocumentLinks(engine, tearleads, {
    dbStatus: "ready",
    execSql: async () => [],
  }).openDocument({
    containerId: FOLDER_ID,
    createIfMissing: true,
    documentId,
    initialDocumentKind: "note",
    initialText: localId,
    localId,
  });
  expect(await note.ensureInitialized()).toBe(true);
  return note;
}

export async function createNoteVault(): Promise<NoteVault> {
  const vaults = createInMemoryEngineClientFactory({ reopenable: true });
  const open = async () => {
    const opened = await vaults.createEngineClient({
      dbName: "/note-vault.db",
      key: "k-test",
      persistence: "memory",
      scopeKey: "scope-test",
    });
    await opened.dispatch({ method: "migrateSchema" });
    return opened;
  };
  let client = await open();
  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: "http://localhost:3001",
    identityProvisioning: "manual",
  });
  await client.dispatch({
    method: "upsertContainer",
    params: {
      displayName: "Folder",
      id: FOLDER_ID,
      organizationId: "org-note-vault",
    },
  });
  return {
    get client() {
      return client;
    },
    folderId: FOLDER_ID,
    tearleads,
    async close() {
      tearleads.dispose();
      await client.close();
      clearInMemoryTestEngineVaults();
    },
    openNote: (engine, localId, documentId) =>
      openNoteWith(engine, tearleads, localId, documentId ?? null),
    async restart() {
      await client.close();
      client = await open();
    },
  };
}
