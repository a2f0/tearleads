import { describe, expect, test } from "bun:test";
import type { ContainerNode } from "@tearleads/client-sdk";
import {
  buildSortedContainerSelectOptions,
  formatContainerPath,
} from "./containerTreeModel";

function makeNode(
  overrides: Partial<ContainerNode> & { id: string; name: string },
): ContainerNode {
  return {
    createdAt: "2026-01-01T00:00:00.000Z",
    effectiveAccessLevel: "admin",
    icon: null,
    kind: "container",
    metadataDocumentId: null,
    organizationId: "org-1",
    parentId: null,
    syncState: {
      category: null,
      lastError: null,
      pendingAttachmentBytes: 0,
      pendingAttachmentCount: 0,
      pendingUpdateCount: 0,
      refusalCode: null,
      status: "synced",
    },
    systemSlot: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("containerTreeModel", () => {
  test("formats hierarchical container paths and breaks cycles safely", () => {
    const nodes = [
      makeNode({ id: "root", name: "Home", parentId: null }),
      makeNode({ id: "work", name: "Work", parentId: "root" }),
      makeNode({ id: "q4", name: "Q4", parentId: "work" }),
      makeNode({ id: "cycle-a", name: "Cycle A", parentId: "cycle-b" }),
      makeNode({ id: "cycle-b", name: "Cycle B", parentId: "cycle-a" }),
    ];
    const byId = new Map(nodes.map((node) => [node.id, node]));

    expect(formatContainerPath(byId, "root")).toBe("Home");
    expect(formatContainerPath(byId, "q4")).toBe("Home / Work / Q4");
    expect(formatContainerPath(byId, "missing")).toBe("");
    expect(formatContainerPath(byId, "cycle-a")).toBe("Cycle B / Cycle A");
  });

  test("builds sorted folder select options with parent path secondary labels", () => {
    const nodes = [
      makeNode({ id: "root", name: "Home", parentId: null }),
      makeNode({ id: "archive-a", name: "Archive", parentId: "work" }),
      makeNode({ id: "archive-b", name: "Archive", parentId: "personal" }),
      makeNode({ id: "work", name: "Work", parentId: "root" }),
      makeNode({ id: "personal", name: "Personal", parentId: "root" }),
    ];
    const options = buildSortedContainerSelectOptions(nodes);
    expect(
      options.map((option) => ({
        id: option.id,
        label: option.label,
        secondaryLabel: option.secondaryLabel,
      })),
    ).toEqual([
      {
        id: "archive-b",
        label: "Archive",
        secondaryLabel: "Home / Personal",
      },
      {
        id: "archive-a",
        label: "Archive",
        secondaryLabel: "Home / Work",
      },
      {
        id: "root",
        label: "Home",
        secondaryLabel: undefined,
      },
      {
        id: "personal",
        label: "Personal",
        secondaryLabel: "Home",
      },
      {
        id: "work",
        label: "Work",
        secondaryLabel: "Home",
      },
    ]);
  });
});
