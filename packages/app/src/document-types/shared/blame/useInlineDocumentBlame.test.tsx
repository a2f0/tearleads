import { afterEach, expect, test } from "bun:test";
import type { EngineClient, EngineSliceView } from "@tearleads/client-sdk";
import type { EngineDocumentBlameReport } from "@tearleads/core/engine-wasm";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { createHostConfigForTest } from "../../../../test/helpers/testHostConfig";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "../../../providers/engine/EngineProvider";
import { AppHostConfigProvider } from "../../../providers/host/AppHostConfigProvider";
import {
  DocumentEngineSliceContext,
  DocumentLocalIdContext,
} from "../../../stores/documents/DocumentsProvider";
import { useInlineDocumentBlame } from "../useInlineDocumentBlame";

afterEach(cleanup);

const WRITER_ID = "22222222-2222-4222-8222-222222222222";

function blameReport(): EngineDocumentBlameReport {
  return {
    contributors: [
      {
        opCount: 1,
        writerKeyFingerprint: "fp-1",
        writerUserId: WRITER_ID,
      },
    ],
    documentKind: "note",
    fieldBlame: [],
    rowBlame: [],
    textBlame: null,
  };
}

function createSlice(
  containerId: string,
  versionVector: string,
): EngineSliceView<"document-session"> {
  return {
    error: null,
    revision: 1,
    slice: "document-session",
    state: {
      attributionBaselinePeers: [],
      attributionSpans: [],
      containerIds: [containerId],
      document: {
        attachments: [],
        documentKind: "note",
        fields: {},
        localId: "loc-1",
        rows: [],
        text: "",
        versionVector,
      },
      localId: "loc-1",
      peerWriters: {},
    },
    status: "ready",
  };
}

test("useInlineDocumentBlame resolves names for the document org, refreshes on contacts sync, and clears across orgs", async () => {
  const contactsListeners = new Set<() => void>();
  const explorerListeners = new Set<() => void>();
  const resolveCalls: Array<{
    readonly organizationId: string | null | undefined;
    readonly userIds: ReadonlyArray<string> | undefined;
  }> = [];
  let org2Name: string | null = null;
  let listHasOrg3 = false;

  const client = {
    close: async () => undefined,
    dispatch: async (cmd: {
      readonly input?: {
        readonly organizationId?: string | null;
        readonly userIds?: ReadonlyArray<string>;
      };
      readonly method: string;
    }) => {
      if (cmd.method === "listContainers") {
        return {
          containers: [
            { id: "ctr-org-2", organizationId: "org-2" },
            ...(listHasOrg3
              ? [{ id: "ctr-org-3", organizationId: "org-3" }]
              : []),
          ],
          kind: "containers" as const,
        };
      }
      if (cmd.method === "inspectDocumentBlame") {
        return {
          kind: "documentBlame" as const,
          result: { blame: blameReport() },
        };
      }
      if (cmd.method === "resolveDisplayIdentities") {
        resolveCalls.push({
          organizationId: cmd.input?.organizationId,
          userIds: cmd.input?.userIds,
        });
        const displayName =
          cmd.input?.organizationId === "org-2" ? org2Name : "Org 3 Name";
        return {
          identities: {
            devices: [],
            users: [
              {
                displayName,
                fallbackLabel: displayName ?? "22222222",
                isSelf: false,
                profileDocumentId: "doc-profile",
                rosterStatus: "active",
                userId: WRITER_ID,
              },
            ],
          },
          kind: "displayIdentities" as const,
        };
      }
      return { kind: "ok" as const };
    },
    isClosed: () => false,
    subscribe: (slice: string, listener: () => void) => {
      if (slice === "contacts") {
        contactsListeners.add(listener);
        return () => contactsListeners.delete(listener);
      }
      if (slice === "explorer") {
        explorerListeners.add(listener);
        return () => explorerListeners.delete(listener);
      }
      return () => undefined;
    },
  } as unknown as EngineClient;

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => client,
    wsUrl: "ws://localhost:3001/events",
  });

  let slice = createSlice("ctr-org-2", "vv-1");
  let engineHost: EngineHostContextValue | null = null;
  const wrapper = ({ children }: { readonly children: ReactNode }) =>
    createElement(
      AppHostConfigProvider,
      { value: hostConfig },
      createElement(
        EngineProvider,
        null,
        createElement(
          DocumentLocalIdContext.Provider,
          { value: "loc-1" },
          createElement(
            DocumentEngineSliceContext.Provider,
            { value: slice },
            children,
          ),
        ),
      ),
    );

  const { rerender, result } = renderHook(
    () => {
      engineHost = useOptionalEngineHost();
      return useInlineDocumentBlame({ enabled: true, id: "blame" });
    },
    { wrapper },
  );

  await act(async () => {
    await engineHost?.open({
      dbName: "inline-blame-test",
      key: "k",
      persistence: "memory",
      scopeKey: "alice",
    });
  });

  act(() => {
    result.current.toggle();
  });

  await waitFor(() => {
    expect(resolveCalls).toHaveLength(1);
  });
  expect(resolveCalls[0]).toEqual({
    organizationId: "org-2",
    userIds: [WRITER_ID],
  });
  expect(result.current.displayNames.size).toBe(0);

  // Roster profile finishes syncing while blame is open -> live refresh resolves name.
  org2Name = "Ada Lovelace";
  act(() => {
    for (const listener of contactsListeners) listener();
  });
  await waitFor(() => {
    expect(result.current.displayNames.get(WRITER_ID)).toBe("Ada Lovelace");
  });

  // Switching to a container not yet listed clears org-2 names and does not
  // fall back to a wrong org; once explorer lists it, org-3 resolves.
  const callsBeforeOrg3 = resolveCalls.length;
  slice = createSlice("ctr-org-3", "vv-2");
  rerender();
  await waitFor(() => {
    expect(result.current.displayNames.size).toBe(0);
  });
  expect(resolveCalls).toHaveLength(callsBeforeOrg3);

  listHasOrg3 = true;
  act(() => {
    for (const listener of explorerListeners) listener();
  });
  await waitFor(() => {
    expect(result.current.displayNames.get(WRITER_ID)).toBe("Org 3 Name");
  });
  expect(resolveCalls.at(-1)?.organizationId).toBe("org-3");
});
