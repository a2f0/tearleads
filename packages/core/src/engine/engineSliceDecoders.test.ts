import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { mapLocalIntent } from "../engine-proto/engineProtoOrgMappers";
import {
  mapGetSliceSnapshotResponse,
  mapSliceRevisionsResponse,
} from "../engine-proto/engineProtoSliceMappers";
import { LocalIntentSummarySchema } from "../generated/tearleads/engine/v1/org_pb";
import {
  GetSliceSnapshotResponseSchema,
  ListSliceRevisionsResponseSchema,
} from "../generated/tearleads/engine/v1/slices_pb";
import {
  ENGINE_SLICE_IDS,
  isEngineSliceId,
  openNativeMemoryEngine,
} from "../native";
import {
  diffEngineSliceRevisions,
  dirtyEngineSlicesForMethod,
  expandEngineSliceInvalidationKeys,
  indexEngineSliceRevisions,
  narrowEngineSliceSnapshot,
} from "./engineSliceHelpers";

describe("@tearleads/core live ViewModel slices", () => {
  test("reads all 10 live slice snapshots and isolates slice revisions", () => {
    const engine = openNativeMemoryEngine({ runtimePeerSeed: "slice-ts-seed" });
    try {
      const initial = engine.listSliceRevisions();
      expect(initial.map((r) => r.slice)).toEqual([...ENGINE_SLICE_IDS]);
      expect(initial.every((r) => r.revision === 0)).toBe(true);

      engine.migrateSchema();
      engine.upsertContainer({
        displayName: "Projects",
        id: "ctr-1",
        organizationId: "org-1",
      });
      engine.saveDocument({
        containerId: "ctr-1",
        documentKind: "contact",
        fields: { firstName: "Grace", lastName: "Hopper" },
        localId: "contact-1",
      });

      const runtime = engine.getSliceSnapshot("runtime");
      expect(runtime.slice).toBe("runtime");
      expect(runtime.state.syncInitialized).toBe(false);
      expect(runtime.state.tableCount).toBeGreaterThan(0);

      const explorer = engine.getSliceSnapshot("explorer", {
        containerId: "ctr-1",
        searchQuery: "Grace",
      });
      expect(explorer.state.containers.map((c) => c.id)).toEqual(["ctr-1"]);
      expect(explorer.state.documents.map((d) => d.localId)).toEqual([
        "contact-1",
      ]);

      const session = engine.getSliceSnapshot("document-session", {
        localId: "contact-1",
      });
      expect(session.state.document?.documentKind).toBe("contact");
      expect(session.state.containerIds).toEqual(["ctr-1"]);

      const history = engine.getSliceSnapshot("document-history", {
        localId: "contact-1",
      });
      expect(history.state.updates).toHaveLength(1);

      const calendar = engine.getSliceSnapshot("calendar");
      expect(calendar.state.items).toEqual([]);

      const queues = engine.getSliceSnapshot("sync-queues");
      expect(queues.state.syncStatus).toBeNull();
      expect(queues.state.intents).toEqual([]);

      const org = engine.getSliceSnapshot("org-manager", {
        organizationId: "org-1",
      });
      expect(org.state.pausedOrganizationIds).toEqual([]);
      expect(org.state.readModel?.organizationId).toBe("org-1");

      const favs = engine.getSliceSnapshot("favorites", {
        containerIds: ["ctr-1", "missing-ctr"],
        documentLocalIds: ["contact-1"],
      });
      expect(favs.state.containers.map((c) => c.id)).toEqual(["ctr-1"]);
      expect(favs.state.documents.map((d) => d.localId)).toEqual(["contact-1"]);

      const contacts = engine.getSliceSnapshot("contacts");
      expect(contacts.state.contacts.map((c) => c.firstName)).toEqual([
        "Grace",
      ]);

      const monitor = engine.getSliceSnapshot("system-monitor");
      expect(monitor.state.tableCount).toBe(runtime.state.tableCount);

      const beforePause = new Map(
        engine.listSliceRevisions().map((r) => [r.slice, r.revision]),
      );
      engine.setOrgSyncPause("org-1", true);
      const afterPause = new Map(
        engine.listSliceRevisions().map((r) => [r.slice, r.revision]),
      );
      expect(afterPause.get("org-manager")).toBe(
        (beforePause.get("org-manager") ?? 0) + 1,
      );
      expect(afterPause.get("contacts")).toBe(beforePause.get("contacts"));
      expect(afterPause.get("explorer")).toBe(beforePause.get("explorer"));
    } finally {
      engine.close();
    }
  });

  test("rejects unknown slice IDs and mismatched snapshot envelopes", () => {
    expect(isEngineSliceId("explorer")).toBe(true);
    expect(isEngineSliceId("unknown")).toBe(false);
    expect(() =>
      mapSliceRevisionsResponse(
        create(ListSliceRevisionsResponseSchema, {
          revisions: [{ revision: 1n, slice: "bogus" }],
        }),
      ),
    ).toThrow(/Invalid engine slice id/);
    expect(() =>
      mapGetSliceSnapshotResponse(
        "runtime",
        create(GetSliceSnapshotResponseSchema, {
          revision: 1n,
          slice: "explorer",
        }),
      ),
    ).toThrow(/Slice snapshot mismatch/);
  });

  test("narrows a snapshot to its own slice and to no other", () => {
    const engine = openNativeMemoryEngine();
    try {
      engine.migrateSchema();
      const snapshot = engine.getSliceSnapshot("explorer");
      for (const slice of ENGINE_SLICE_IDS) {
        expect(narrowEngineSliceSnapshot(slice, snapshot)).toBe(
          slice === "explorer" ? snapshot : null,
        );
      }
    } finally {
      engine.close();
    }
  });

  test("rejects unknown lanes and statuses of waiting changes", () => {
    const intent = (lane: string, syncStatus: string) =>
      mapLocalIntent(create(LocalIntentSummarySchema, { lane, syncStatus }));
    expect(intent("container.move", "blocked")).toMatchObject({
      lane: "container.move",
      syncStatus: "blocked",
    });
    expect(() => intent("container-move", "blocked")).toThrow(
      /Invalid local intent lane/,
    );
    expect(() => intent("container.move", "waiting")).toThrow(
      /Invalid local intent status/,
    );
  });

  test("TS dirtyEngineSlicesForMethod matches Rust slice attribution across mutations", () => {
    const engine = openNativeMemoryEngine();
    const assertParity = (
      label: string,
      tsRaw: ReadonlyArray<string>,
      run: () => void,
    ) => {
      const before = indexEngineSliceRevisions(engine.listSliceRevisions());
      run();
      const rustDirty = [
        ...diffEngineSliceRevisions(before, engine.listSliceRevisions()),
      ].sort();
      const tsDirty = [...expandEngineSliceInvalidationKeys(tsRaw)].sort();
      expect(tsDirty, label).toEqual(rustDirty);
    };

    try {
      assertParity(
        "migrateSchema",
        dirtyEngineSlicesForMethod("migrateSchema"),
        () => {
          engine.migrateSchema();
        },
      );
      assertParity(
        "upsertContainer",
        dirtyEngineSlicesForMethod("upsertContainer"),
        () => {
          engine.upsertContainer({
            displayName: "Parity Folder",
            id: "ctr-parity",
            organizationId: "org-parity",
          });
        },
      );
      assertParity(
        "saveDocument(note)",
        dirtyEngineSlicesForMethod("saveDocument", {
          calendarChanged: false,
          calendarItemCount: 0,
          contactChanged: false,
          contactProjected: false,
          documentKind: "note",
        }),
        () => {
          const res = engine.saveDocument({
            containerId: "ctr-parity",
            documentKind: "note",
            localId: "doc-parity-note",
            text: "plain note",
          });
          expect(res.contactChanged).toBe(false);
          expect(res.calendarChanged).toBe(false);
        },
      );
      assertParity(
        "saveDocument(contact)",
        dirtyEngineSlicesForMethod("saveDocument", {
          calendarChanged: false,
          calendarItemCount: 0,
          contactChanged: true,
          contactProjected: true,
          documentKind: "contact",
        }),
        () => {
          engine.saveDocument({
            containerId: "ctr-parity",
            documentKind: "contact",
            fields: { firstName: "Grace" },
            localId: "doc-parity-contact",
          });
        },
      );
      assertParity(
        "saveDocument(contact update without repeating kind)",
        dirtyEngineSlicesForMethod("saveDocument", {
          calendarChanged: false,
          calendarItemCount: 0,
          contactChanged: true,
          contactProjected: true,
          documentKind: undefined,
        }),
        () => {
          const res = engine.saveDocument({
            fields: { firstName: "Grace M." },
            localId: "doc-parity-contact",
          });
          expect(res.contactProjected).toBe(true);
          expect(res.contactChanged).toBe(true);
        },
      );
      assertParity(
        "saveDocument(todo_list adds due date)",
        dirtyEngineSlicesForMethod("saveDocument", {
          calendarChanged: true,
          calendarItemCount: 1,
          contactChanged: false,
          contactProjected: false,
          documentKind: "todo_list",
        }),
        () => {
          const res = engine.saveDocument({
            containerId: "ctr-parity",
            documentKind: "todo_list",
            localId: "doc-parity-todo",
            rows: [
              {
                fields: { dueDate: "2026-09-01", text: "Milestone" },
                id: "row-1",
              },
            ],
          });
          expect(res.calendarItemCount).toBe(1);
          expect(res.calendarChanged).toBe(true);
        },
      );
      assertParity(
        "saveDocument(todo_list completes due date -> removal)",
        dirtyEngineSlicesForMethod("saveDocument", {
          calendarChanged: true,
          calendarItemCount: 0,
          contactChanged: false,
          contactProjected: false,
          documentKind: undefined,
        }),
        () => {
          const res = engine.saveDocument({
            localId: "doc-parity-todo",
            rows: [
              {
                fields: {
                  completedAt: "2026-08-20T00:00:00Z",
                  dueDate: "2026-09-01",
                  text: "Milestone",
                },
                id: "row-1",
              },
            ],
          });
          expect(res.calendarItemCount).toBe(0);
          expect(res.calendarChanged).toBe(true);
        },
      );
      assertParity(
        "setOrgSyncPause",
        dirtyEngineSlicesForMethod("setOrgSyncPause"),
        () => {
          engine.setOrgSyncPause("org-parity", true);
        },
      );
      assertParity(
        "deleteDocument",
        dirtyEngineSlicesForMethod("deleteDocument"),
        () => {
          engine.deleteDocument("doc-parity-note", { force: true });
        },
      );
      // A note goes with its folder, so this covers the note's slices as well.
      engine.upsertContainer({
        displayName: "Parity Child",
        id: "ctr-parity-child",
        organizationId: "org-parity",
        parentId: "ctr-parity",
      });
      engine.saveDocument({
        containerId: "ctr-parity-child",
        documentKind: "note",
        localId: "doc-parity-linked",
        text: "in the purged folder",
      });
      assertParity(
        "purgeContainer",
        dirtyEngineSlicesForMethod("purgeContainer"),
        () => {
          engine.purgeContainer("ctr-parity-child");
        },
      );
      expect(
        engine.getSliceSnapshot("document-session", {
          localId: "doc-parity-linked",
        }).state.document,
      ).toBeNull();
      const exported = engine.exportBackup({
        allowUnencrypted: true,
        includeBlobs: false,
      });
      assertParity(
        "restoreBackup",
        dirtyEngineSlicesForMethod("restoreBackup"),
        () => {
          engine.restoreBackup(exported.bytes, { allowUnencrypted: true });
        },
      );
      assertParity(
        "syncStart(init+setSession)",
        dirtyEngineSlicesForMethod("syncStart"),
        () => {
          engine.syncInit({
            apiOrigin: "https://api.example.test",
            deviceId: "dev-parity",
            userId: "user-parity",
          });
          engine.syncSetSession({
            issuedAtMs: Date.now(),
            token: "tok-parity",
            userId: "user-parity",
          });
        },
      );
      assertParity(
        "syncLogout",
        dirtyEngineSlicesForMethod("syncLogout"),
        () => {
          engine.syncLogout();
        },
      );
      assertParity(
        "readOnly(listContainers)",
        dirtyEngineSlicesForMethod("listContainers"),
        () => {
          engine.listContainers();
        },
      );
      assertParity("writeBlob", dirtyEngineSlicesForMethod("writeBlob"), () => {
        engine.writeBlob("parity-blob", new Uint8Array([1, 2, 3]));
      });
      assertParity(
        "deleteBlob",
        dirtyEngineSlicesForMethod("deleteBlob"),
        () => {
          engine.deleteBlob("parity-blob");
        },
      );
      // Unknown and prototype keys are ignored by expandEngineSliceInvalidationKeys.
      expect(
        expandEngineSliceInvalidationKeys([
          "constructor",
          "toString",
          "hasOwnProperty",
          "containers",
          "documents",
          "blobs",
        ]),
      ).toEqual([]);
    } finally {
      engine.close();
    }
  });
});
