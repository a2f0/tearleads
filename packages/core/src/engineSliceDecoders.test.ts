import { describe, expect, test } from "bun:test";
import {
  decodeSliceRevisions,
  decodeSliceSnapshot,
} from "./engineSliceDecoders";
import {
  ENGINE_SLICE_IDS,
  isEngineSliceId,
  openNativeMemoryEngine,
} from "./native";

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
      decodeSliceRevisions({ revisions: [{ revision: 1, slice: "bogus" }] }),
    ).toThrow(/Invalid engine slice id/);
    expect(() =>
      decodeSliceSnapshot("runtime", {
        revision: 1,
        slice: "explorer",
        state: {},
      }),
    ).toThrow(/Slice snapshot mismatch/);
  });
});
