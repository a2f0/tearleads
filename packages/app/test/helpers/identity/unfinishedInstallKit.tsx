import { expect, spyOn } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import { waitFor } from "@testing-library/react";
import { sql } from "drizzle-orm";
import { useSyncExternalStore } from "react";
import * as SystemBootstrap from "../../../src/providers/system-bootstrap/SystemBootstrapProvider";
import { interact } from "../dual-pane/dualPaneCore";
import { appTestRuntimeModuleUrl } from "../msw/apiModuleUrls";
import { useTestApiAppHandlers } from "../msw/server";
import { requestPath } from "../pane/dualPaneRequestSummary";
import {
  isContactsNode,
  listVaultContainers,
} from "../pane/paneContactsFolders";
import {
  renderLifecyclePane,
  unmountLifecyclePane,
  waitForLifecycleQuiet,
} from "../pane/paneLifecycleTestUtils";
import {
  createAccount,
  enterPhrase,
  type Install,
  installConfig,
  signedIn,
  storedDevice,
  TIMEOUT,
} from "./removedInstallKit";

/** What the API does not let through, set by a test while it runs. */
export function useFaultyApi() {
  const faults = {
    /** It refuses the device list of an install that adds itself. */
    refusesDevices: false,
    /** How often an install began to sign in. */
    signIns: 0,
    /** It names the folders and documents, and does not send their content. */
    withholdsDocuments: false,
  };
  useTestApiAppHandlers({
    rewriteResponse: async (request, response) => {
      const path = requestPath(request.url);
      if (path === "/auth/challenge") {
        faults.signIns += 1;
        return navigator.onLine ? response : Response.error();
      }
      if (
        faults.withholdsDocuments &&
        /^\/documents\/(pulls\/query|[^/]+\/sync)$/u.test(path)
      )
        return new Response(null, { status: 503 });
      return faults.refusesDevices &&
        request.method === "PUT" &&
        path === "/auth/device-state"
        ? new Response(null, { status: 403 })
        : response;
    },
  });
  return faults;
}

/** Takes the device's connection away until it is given back. */
export function goOffline() {
  // The browser defines it on the prototype.
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: false,
  });
  window.dispatchEvent(new Event("offline"));
  return async () => {
    Reflect.deleteProperty(navigator, "onLine");
    await interact(() => {
      window.dispatchEvent(new Event("online"));
    });
  };
}

/**
 * Has the page hear that its system bootstrap cannot run yet, until `release`.
 * `watch` follows what it would have heard.
 */
export function holdSystemBootstrap() {
  const read = SystemBootstrap.useSystemBootstrap;
  const pages = new Set<() => void>();
  const watch = { held: true, runs: 0, status: "idle" };
  const refuse = async () => {
    watch.runs += 1;
    return { completed: false };
  };
  const follow = (page: () => void) => {
    pages.add(page);
    return () => pages.delete(page);
  };
  const useWatched = (): ReturnType<typeof read> => {
    const answer = read();
    const isHeld = useSyncExternalStore(follow, () => watch.held);
    watch.status = answer.status;
    return isHeld
      ? { ...answer, ensureBootstrapped: refuse, status: "waiting" }
      : answer;
  };
  const spy = spyOn(SystemBootstrap, "useSystemBootstrap").mockImplementation(
    useWatched,
  );
  return {
    release: () =>
      interact(() => {
        watch.held = false;
        for (const page of pages) page();
      }),
    stop: () => spy.mockRestore(),
    watch,
  };
}

/** Loses what the browser stored of the session, and of the identity too. */
export function loseSession({ andIdentity = false } = {}): void {
  for (const key of Object.keys(localStorage)) {
    if (
      key.startsWith("tearleads.local-session:") ||
      (andIdentity && key.startsWith("tearleads.local-identity-registry:"))
    )
      localStorage.removeItem(key);
  }
}

export type Unfinished = "refusesDevices" | "withholdsDocuments" | "finished";

/**
 * Two installs of an account: the one that created it, and one that was closed
 * before the account's first downloads arrived, before it was added, or only
 * once it was finished. The second is signed in while `use` runs.
 */
export async function closeUnfinishedInstall(
  faults: ReturnType<typeof useFaultyApi>,
  why: Unfinished,
  use: (install: Install) => Promise<void> = async () => undefined,
) {
  const created = renderLifecyclePane(installConfig("created", false));
  const seedPhrase = await createAccount(created);
  const config = installConfig("restored", true);
  const install = renderLifecyclePane(config);
  if (why !== "finished") faults[why] = true;
  await enterPhrase(install, seedPhrase);
  await waitFor(() => expect(signedIn(install)).toBe(true), TIMEOUT);
  if (why !== "refusesDevices") {
    await waitFor(
      async () =>
        expect((await storedDevice(install))?.status).toBe("enrolled"),
      TIMEOUT,
    );
  }
  await waitForLifecycleQuiet();
  const deviceId = (await storedDevice(install))?.deviceId;
  await use(install);
  await unmountLifecyclePane(install);
  if (why !== "finished") faults[why] = false;
  return {
    config,
    created,
    deviceId,
    onServer: await serverContents(),
    seedPhrase,
  };
}

/** The ids of the folders and of the documents in them that the API holds. */
export async function serverContents() {
  const { db } = await import(appTestRuntimeModuleUrl);
  const ids = async (query: ReturnType<typeof sql>): Promise<string[]> =>
    (await db.execute(query)).rows.map((row: { id: string }) => row.id);
  return {
    documents: await ids(sql`
      select id from documents
      where id not in (select document_id from container_metadata_documents)
      order by id
    `),
    folders: await ids(sql`select id from containers order by id`),
  };
}

/** The Contacts folders that the install holds, and the contacts in them. */
export async function vaultContacts(client: EngineClient | null) {
  if (!client) throw new Error("Expected an engine.");
  const folders = (await listVaultContainers(client)).filter(isContactsNode);
  const contacts: Array<{ documentId: string | null; title: string }> = [];
  for (const { id } of folders) {
    const answer = await client.dispatch({
      containerId: id,
      method: "listDocuments",
    });
    if (answer.kind !== "documents")
      throw new Error(`Unexpected listDocuments result: ${answer.kind}`);
    for (const { documentId, title } of answer.documents)
      contacts.push({ documentId, title });
  }
  return {
    contacts: contacts.toSorted((a, b) => a.title.localeCompare(b.title, "en")),
    folders: folders.map(({ id }) => id),
  };
}
