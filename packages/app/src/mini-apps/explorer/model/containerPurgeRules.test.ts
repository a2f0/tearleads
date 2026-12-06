import { expect, test } from "bun:test";
import {
  type ContainerNode,
  type DocumentSummary,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { canPurgeDocumentFromContainerNode } from "./containerRules";

function containerWithAccess(
  effectiveAccessLevel?: ContainerNode["effectiveAccessLevel"],
): ContainerNode {
  return {
    effectiveAccessLevel,
    id: "trash",
    kind: "container",
    name: "Trash",
    organizationId: "org-1",
    parentId: "root",
    syncState: syncedContainerDocumentObjectSyncState,
  };
}

function docSummary(
  overrides: Partial<DocumentSummary>,
): Pick<DocumentSummary, "containerId" | "documentId"> {
  return {
    containerId: "trash",
    documentId: "remote-1",
    ...overrides,
  };
}

test("canPurgeDocumentFromContainerNode requires admin for remote documents and write for local-only documents", () => {
  const cases: ReadonlyArray<{
    readonly expected: boolean;
    readonly document:
      | Pick<DocumentSummary, "containerId" | "documentId">
      | undefined;
    readonly container: ContainerNode | null | undefined;
  }> = [
    {
      container: containerWithAccess("admin"),
      document: docSummary({ documentId: "remote-1" }),
      expected: true,
    },
    {
      container: containerWithAccess("write"),
      document: docSummary({ documentId: "remote-1" }),
      expected: false,
    },
    {
      container: containerWithAccess("read"),
      document: docSummary({ documentId: "remote-1" }),
      expected: false,
    },
    {
      container: containerWithAccess(undefined),
      document: docSummary({ documentId: "remote-1" }),
      expected: false,
    },
    {
      container: containerWithAccess("admin"),
      document: docSummary({ documentId: null }),
      expected: true,
    },
    {
      container: containerWithAccess("write"),
      document: docSummary({ documentId: null }),
      expected: true,
    },
    {
      container: containerWithAccess("read"),
      document: docSummary({ documentId: null }),
      expected: false,
    },
    {
      container: containerWithAccess("admin"),
      document: docSummary({ containerId: null, documentId: null }),
      expected: false,
    },
    {
      container: null,
      document: docSummary({ documentId: null }),
      expected: false,
    },
    {
      container: containerWithAccess("admin"),
      document: undefined,
      expected: false,
    },
  ];
  for (const { container, document, expected } of cases) {
    expect(canPurgeDocumentFromContainerNode(document, container)).toBe(
      expected,
    );
  }
});
