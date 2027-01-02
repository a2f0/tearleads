import { afterEach, expect, test } from "bun:test";
import type {
  ContainerDocumentLinks,
  DocumentSummary,
} from "@tearleads/client-sdk";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import { act, cleanup } from "@testing-library/react";
import {
  createExplorerContainerNode,
  createExplorerDocumentSummary,
  createExplorerRulesContextFixture,
  renderSelectedDocumentActionsHarness,
} from "../../../../test/helpers/explorer-hooks/documentActionTestFixtures";
import { EXPLORER_ORPHANED_DOCUMENTS_ID } from "../../../stores/explorer/orphanedDocuments";

afterEach(() => cleanup());

const trashSystemSlot = deriveOrganizationTrashSystemSlot("org-1");
const { rulesContext } = await createExplorerRulesContextFixture({
  trashSystemSlot,
});
const nodes = [
  createExplorerContainerNode("source", { effectiveAccessLevel: "admin" }),
  createExplorerContainerNode("other", { effectiveAccessLevel: "admin" }),
  createExplorerContainerNode("read-only", { effectiveAccessLevel: "read" }),
  createExplorerContainerNode("trash", { systemSlot: trashSystemSlot }),
];
const note = createExplorerDocumentSummary({
  containerId: "source",
  documentKind: "note",
});

type Actions = ReturnType<
  typeof renderSelectedDocumentActionsHarness
>["view"]["result"]["current"];

const ACTIONS = {
  activate: (actions: Actions) =>
    actions.activateLinkedDocument(note.id, "other"),
  link: (actions: Actions) => actions.linkDocument(note.id, "other"),
  move: (actions: Actions) => actions.moveDocument(note.id, "other"),
  purge: (actions: Actions) => actions.purgeDocument(note.id),
  unlink: (actions: Actions) => actions.unlinkDocument(note.id, "source"),
};
type ActionName = keyof typeof ACTIONS;
const ACTION_NAMES = Object.keys(ACTIONS) as ActionName[];
const WRITER_ACTIONS = ACTION_NAMES.filter((name) => name !== "activate");

interface Setup {
  readonly allows?: Partial<
    Pick<
      ContainerDocumentLinks,
      "canMutateDocumentLinks" | "canMutateUnsyncedDocumentLinks" | "infra"
    >
  >;
  /** What the data layer does with a link: changes it, or finds it as asked. */
  readonly changesLinks?: boolean;
  readonly loaded?: DocumentSummary | null;
  readonly orphan?: DocumentSummary | null;
  /** The document as it is on screen; null if it isn't. */
  readonly shown?: DocumentSummary | null;
}

/** Runs one action and reports what reached the data layer and the sidebar. */
async function run(
  action: (actions: Actions) => Promise<unknown>,
  {
    allows,
    changesLinks = true,
    loaded = null,
    orphan = null,
    shown = note,
  }: Setup = {},
) {
  const sent: string[] = [];
  const loads: Array<string | undefined> = [];
  const refreshed: string[] = [];
  const answerLink =
    (name: string) => async (input: { note: DocumentSummary }) => {
      sent.push(name);
      return changesLinks ? input.note : null;
    };
  const { purges, view } = renderSelectedDocumentActionsHarness({
    appData: {
      linkDocumentToContainer: answerLink("link"),
      moveDocumentToContainer: async (input) => {
        sent.push("move");
        return { linksChanged: changesLinks, note: input.note };
      },
      setActiveDocumentContainer: async (input) => {
        sent.push("activate");
        return input.note;
      },
      unlinkDocumentFromContainer: answerLink("unlink"),
      ...allows,
    },
    documentSummaries: shown ? [shown] : [],
    linkedContainerIdsByDocumentId: new Map([["remote-document-1", []]]),
    loadDocumentSummary: async (_id, containerId) => {
      loads.push(containerId);
      return loaded;
    },
    loadOrphanedDocumentSummary: async () => orphan,
    nodes,
    onDocumentLinksChanged: (ids) => refreshed.push(...ids),
    rulesContext,
  });
  const answer = await action(view.result.current);
  if (purges.length > 0) sent.push("purge");
  return { answer, loads, purges, refreshed, sent };
}

/** The action was turned down before anything was sent. */
function expectRefused({
  answer,
  refreshed,
  sent,
}: Awaited<ReturnType<typeof run>>) {
  expect({ answer, refreshed, sent }).toEqual({
    answer: null,
    refreshed: [],
    sent: [],
  });
}

for (const name of ACTION_NAMES) {
  test(`${name} uses the document on screen, and loads one that isn't`, async () => {
    const shown = await run(ACTIONS[name]);
    expect(shown).toMatchObject({ loads: [], sent: [name] });

    const loaded = await run(ACTIONS[name], { loaded: note, shown: null });
    expect(loaded).toMatchObject({ loads: [undefined], sent: [name] });

    expectRefused(await run(ACTIONS[name], { shown: null }));
  });
}

test("a reader may look at a document in another folder, and nothing else", async () => {
  const shown = { ...note, effectiveAccessLevel: "read" as const };
  expect((await run(ACTIONS.activate, { shown })).sent).toEqual(["activate"]);
  for (const name of WRITER_ACTIONS) {
    expectRefused(await run(ACTIONS[name], { shown }));
  }
});

test("a folder is told of a link that changed, and of no other", async () => {
  const changed: ReadonlyArray<[ActionName, string[]]> = [
    ["link", ["other"]],
    ["unlink", ["source"]],
    ["move", ["other", "source"]],
  ];
  for (const [name, folders] of changed) {
    expect((await run(ACTIONS[name])).refreshed).toEqual(folders);
    expect(await run(ACTIONS[name], { changesLinks: false })).toMatchObject({
      refreshed: [],
      sent: [name],
    });
  }
});

test("each action needs what the data layer can do right now", async () => {
  expectRefused(
    await run(ACTIONS.link, {
      allows: { canMutateUnsyncedDocumentLinks: false },
    }),
  );
  expectRefused(
    await run(ACTIONS.unlink, { allows: { canMutateDocumentLinks: false } }),
  );
  expectRefused(
    await run(ACTIONS.activate, {
      allows: {
        infra: { dbStatus: "loading" } as ContainerDocumentLinks["infra"],
      },
    }),
  );
});

test("links stay as they are in a folder that the viewer can only read", async () => {
  expectRefused(
    await run(ACTIONS.link, { shown: { ...note, containerId: "read-only" } }),
  );
  expectRefused(
    await run((actions) => actions.unlinkDocument(note.id, "read-only")),
  );
});

test("a document in the Trash is not linked to another folder", async () => {
  expectRefused(
    await run(ACTIONS.link, { shown: { ...note, containerId: "trash" } }),
  );
});

test("a document reached through a folder has to be in it still", async () => {
  const through = (actions: Actions) =>
    actions.purgeDocument(note.id, "source");
  expect(await run(through, { loaded: note })).toMatchObject({
    loads: ["source"],
    sent: ["purge"],
  });
  for (const loaded of [null, { ...note, containerId: "other" }]) {
    expectRefused(await run(through, { loaded }));
  }
});

test("a purge from Recovery says that it came from there", async () => {
  const unfiled = { ...note, containerId: null };
  const { purges } = await run(
    (actions) => actions.purgeDocument(note.id, EXPLORER_ORPHANED_DOCUMENTS_ID),
    { loaded: unfiled },
  );
  expect(purges).toEqual([
    {
      expectedContainerId: EXPLORER_ORPHANED_DOCUMENTS_ID,
      expectedTrashId: undefined,
      note: unfiled,
    },
  ]);
});

test("a document without a folder is moved only if Recovery has the same one", async () => {
  const shown = { ...note, containerId: null };
  expect((await run(ACTIONS.move, { orphan: shown, shown })).sent).toEqual([
    "move",
  ]);
  expectRefused(
    await run(ACTIONS.move, {
      orphan: { ...shown, documentId: "another-document" },
      shown,
    }),
  );
});

test("purge action binds menu folder and Trash root into PurgeDocumentInput", async () => {
  const trashId = "trash-container";
  const subId = "trash-subfolder";
  const trashSlot = deriveOrganizationTrashSystemSlot("org-1");
  const { rulesContext } = await createExplorerRulesContextFixture({
    currentOrganizationId: null,
    trashSystemSlot: trashSlot,
  });
  const note = createExplorerDocumentSummary({
    containerId: subId,
    documentKind: "note",
    id: "local-trashed-1",
  });
  const { purges, view } = renderSelectedDocumentActionsHarness({
    documentSummaries: [note],
    loadDocumentSummary: async (id, source) =>
      id === note.id && source === subId ? note : null,
    nodes: [
      createExplorerContainerNode("root-container", {
        name: "/",
        parentId: null,
      }),
      createExplorerContainerNode(trashId, { systemSlot: trashSlot }),
      createExplorerContainerNode(subId, {
        effectiveAccessLevel: "admin",
        parentId: trashId,
      }),
    ],
    rulesContext,
  });

  await act(() => view.result.current.purgeDocument(note.id, subId, trashId));

  expect(purges).toEqual([
    { expectedContainerId: subId, expectedTrashId: trashId, note },
  ]);
});
