import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createMemoryBlobStore,
  type EngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
  type Tearleads,
} from "@tearleads/client-sdk";
import { cleanup, render } from "@testing-library/react";
import { createFakeEngineClient } from "../../../test/helpers/fakeEngineClient";
import * as EngineProvider from "../engine/EngineProvider";
import * as AppHostConfigProvider from "../host/AppHostConfigProvider";
import * as LocalKeyringLockProvider from "../local-keyring/LocalKeyringLockProvider";
import * as LogProvider from "../logging/LogProvider";
import { TearleadsProvider, useTearleads } from "../sdk/TearleadsProvider";
import * as SyncModeProvider from "../sync-mode/SyncModeProvider";
import { useEngineDocumentAttributionVoids } from "./useEngineDocumentAttributionVoids";

const restores: Array<() => void> = [];
const TEST_API_ORIGIN = "https://api.example.test";
const TEST_DOC_ID = "7b0f6f9e-5f0e-4c3e-9c5c-0c1f3f0a0001";
const TEST_USER_ALICE = "11111111-1111-4111-8111-111111111111";
const TEST_USER_FORGER = "22222222-2222-4222-8222-222222222222";
const TEST_FP_ALICE = "a".repeat(64);
const TEST_FP_FORGER = "b".repeat(64);

afterEach(() => {
  cleanup();
  for (const restore of restores.splice(0)) restore();
});

test("useEngineDocumentAttributionVoids wires TearleadsProvider attribution through listDocumentFinalVoidUpdateIds", async () => {
  const seenPaths: string[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    req: Parameters<typeof fetch>[0],
  ) => {
    const url = new URL(
      typeof req === "string"
        ? req
        : req instanceof URL
          ? req.toString()
          : req.url,
    );
    seenPaths.push(url.pathname);
    if (url.pathname === `/documents/${TEST_DOC_ID}/attribution/ranges`) {
      return Response.json({
        attributionRevision: 5,
        documentId: TEST_DOC_ID,
        hasMore: false,
        items: [
          {
            authorityKind: "direct",
            createdAt: "2026-12-21T00:00:00.000Z",
            endCounter: 4,
            peerId: "1",
            signedAt: "2026-12-21T00:00:00.000Z",
            startCounter: 0,
            updateId: "upd-good",
            writerKeyFingerprint: TEST_FP_ALICE,
            writerUserId: TEST_USER_ALICE,
          },
          {
            authorityKind: "direct",
            createdAt: "2026-12-21T00:01:00.000Z",
            endCounter: 9,
            peerId: "1",
            signedAt: "2026-12-21T00:01:00.000Z",
            startCounter: 4,
            updateId: "upd-void",
            writerKeyFingerprint: TEST_FP_FORGER,
            writerUserId: TEST_USER_FORGER,
          },
        ],
        nextCursor: null,
      });
    }
    if (url.pathname === `/documents/${TEST_DOC_ID}/attribution`) {
      return Response.json(
        {
          attributionRevision: 5,
          documentId: TEST_DOC_ID,
          segments: [
            {
              authorityKind: "direct",
              endCounter: 9,
              peerId: "1",
              startCounter: 0,
              writerKeyFingerprint: TEST_FP_FORGER,
              writerUserId: TEST_USER_FORGER,
            },
          ],
          truncated: false,
        },
        {
          headers: {
            "Cache-Control": "private, no-cache",
            ETag: 'W/"test-attribution"',
          },
        },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch);
  restores.push(() => fetchSpy.mockRestore());

  const dispatched: EngineClientCommand[] = [];
  const client: EngineClient = createFakeEngineClient({
    async dispatch(command): Promise<EngineClientCommandResult> {
      dispatched.push(command);
      if (command.method === "listDocumentFinalVoidUpdateIds") {
        return {
          kind: "documentFinalVoidUpdateIds",
          updateIds: ["upd-void"],
        };
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
  }).client;

  const spies = [
    spyOn(AppHostConfigProvider, "useAppHostConfig").mockReturnValue({
      apiBaseUrl: TEST_API_ORIGIN,
      createBlobStore: () => createMemoryBlobStore(),
      localIdentityNamespace: "test-ns",
    } as unknown as ReturnType<typeof AppHostConfigProvider.useAppHostConfig>),
    spyOn(LocalKeyringLockProvider, "useLocalKeyringLock").mockReturnValue({
      createLocalKeyring: () => {
        throw new Error("unused");
      },
      isLocked: false,
    } as unknown as ReturnType<
      typeof LocalKeyringLockProvider.useLocalKeyringLock
    >),
    spyOn(LogProvider, "useLog").mockReturnValue({
      log: () => undefined,
      logError: () => undefined,
    }),
    spyOn(SyncModeProvider, "useSyncMode").mockReturnValue({
      setSyncEnabled: () => undefined,
      syncEnabled: true,
    } as unknown as ReturnType<typeof SyncModeProvider.useSyncMode>),
    spyOn(EngineProvider, "useOptionalEngineHost").mockReturnValue(null),
  ];
  restores.push(...spies.map((spy) => () => spy.mockRestore()));

  let captured: Tearleads | null = null;
  function Probe({ active }: { readonly active: EngineClient | null }) {
    captured = useTearleads();
    useEngineDocumentAttributionVoids(active);
    return null;
  }

  const view = render(
    <TearleadsProvider>
      <Probe active={client} />
    </TearleadsProvider>,
  );
  if (!captured) throw new Error("Expected Tearleads context");
  const tearleads: Tearleads = captured;
  tearleads.session.setContext({
    authToken: "tok-1",
    defaultOrganizationId: "org-1",
    isAuthenticated: true,
    organizationId: "org-1",
    userId: TEST_USER_ALICE,
  });

  const page = await tearleads.containerContents.loadDocumentAttributionRanges({
    cursor: null,
    documentId: TEST_DOC_ID,
    limit: 100,
  });
  expect(page.items.map((item) => item.updateId)).toEqual(["upd-good"]);
  expect(page.voidUpdateIds).toEqual(["upd-void"]);

  const compact =
    await tearleads.containerContents.loadDocumentEditAttribution(TEST_DOC_ID);
  expect(compact?.segments).toEqual([
    {
      authorityKind: "direct",
      endCounter: 4,
      peerId: "1",
      startCounter: 0,
      writerKeyFingerprint: TEST_FP_ALICE,
      writerUserId: TEST_USER_ALICE,
    },
  ]);
  expect(seenPaths).toEqual([
    `/documents/${TEST_DOC_ID}/attribution/ranges`,
    `/documents/${TEST_DOC_ID}/attribution/ranges`,
  ]);
  expect(
    dispatched.filter((c) => c.method === "listDocumentFinalVoidUpdateIds"),
  ).toHaveLength(2);

  // Clearing the active engine deregisters the loader cleanly.
  view.rerender(
    <TearleadsProvider>
      <Probe active={null} />
    </TearleadsProvider>,
  );
  const afterDeregister =
    await tearleads.containerContents.loadDocumentEditAttribution(TEST_DOC_ID);
  expect(afterDeregister?.segments[0]?.writerUserId).toBe(TEST_USER_FORGER);
  expect(seenPaths.at(-1)).toBe(`/documents/${TEST_DOC_ID}/attribution`);
});
