import { generateSigningKeyPair } from "@tearleads/crypto";
import { quietLogger } from "../../../test/helpers/data/clientTestSupport";
import { createEngineRuntimeShell } from "../../client/runtime/engineRuntimeShell";
import { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
import type { EngineClient, EngineClientCommandResult } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { bindEngineSessionRoot } from "./engineSessionRoot";

export const API_BASE_URL = "https://api.example.test";
export const OWN_ROOT = "own-root";
export const SHARED_FOLDER = "folder-shared-with-others";

export type Command = Parameters<EngineClient["dispatch"]>[0];
type RootInput = Extract<Command, { method: "getOrganizationRoot" }>["input"];

/** An engine whose verified roots the test sets. */
export function createRootEngine() {
  const verified = new Map<string, string>();
  const asked: RootInput[] = [];
  const incidents: Array<
    Extract<Command, { method: "recordSecurityIncident" }>["input"]
  > = [];
  const listeners = new Set<() => void>();
  const restartListeners = new Set<() => void>();
  let localRoot: string | null = null;
  let whileAnswering: (() => void) | null = null;
  const client: EngineClient = {
    close: async () => undefined,
    deleteDatabase: async () => undefined,
    async dispatch(command: Command): Promise<EngineClientCommandResult> {
      if (command.method === "recordSecurityIncident") {
        incidents.push(command.input);
        return { incident: null, kind: "securityIncidentRecorded" };
      }
      if (command.method !== "getOrganizationRoot")
        throw new Error(`unexpected command: ${command.method}`);
      const { input } = command;
      asked.push(input);
      const root = {
        localRootContainerId: localRoot,
        rootContainerId: verified.get(input.organizationId ?? "") ?? null,
      };
      const interrupt = whileAnswering;
      whileAnswering = null;
      interrupt?.();
      return { kind: "organizationRoot", root };
    },
    getRevisions: async () => [],
    getSnapshot: (slice) => ({
      error: null,
      revision: null,
      slice,
      state: null,
      status: "loading",
    }),
    onEngineRestart(listener: () => void) {
      restartListeners.add(listener);
      return () => {
        restartListeners.delete(listener);
      };
    },
    onSyncError: () => () => undefined,
    onSyncStatus: () => () => undefined,
    refreshSlice: async () => {
      throw new Error("not used");
    },
    subscribe(_slice: string, listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    terminateNow: () => undefined,
  };
  return {
    asked,
    client,
    incidents,
    listeners,
    foldersChanged() {
      for (const listener of listeners) listener();
    },
    /** Another engine serves the same client now, with the same database. */
    replaced() {
      for (const listener of restartListeners) listener();
    },
    restartListeners,
    setLocalRoot(id: string | null) {
      localRoot = id;
    },
    verified,
    whileAnswering(listener: () => void) {
      whileAnswering = listener;
    },
  };
}

export function createTab(): Tearleads {
  return createEngineRuntimeShell({
    apiBaseUrl: API_BASE_URL,
    blobStore: createMemoryBlobStore(),
    identity: {
      signingFingerprint: "alice-fingerprint",
      signingKeyPair: generateSigningKeyPair(new Uint8Array(32).fill(7)),
    },
    logger: quietLogger,
  });
}

export function signInAnswer(
  rootContainerId: string,
  organizationId = "org-1",
) {
  return { organizationId, rootContainerId, token: "token-2", userId: "alice" };
}

export const SIGNED_IN = {
  authToken: "token-1",
  defaultOrganizationId: "org-1",
  isAuthenticated: true,
  organizationId: "org-1",
  userId: "alice",
} as const;

export function signedInTab(): Tearleads {
  const tab = createTab();
  tab.session.setContext(SIGNED_IN);
  return tab;
}

export function follow(
  engine: ReturnType<typeof createRootEngine>,
  tab: Tearleads,
) {
  return bindEngineSessionRoot(engine.client, tab, {
    apiBaseUrl: API_BASE_URL,
  });
}

export async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
}
