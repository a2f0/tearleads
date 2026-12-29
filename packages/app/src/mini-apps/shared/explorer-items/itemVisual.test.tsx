import { afterEach, describe, expect, test } from "bun:test";
import { syncedContainerDocumentObjectSyncState } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { getSharedItemDisplayName, renderSharedItemVisual } from "./itemVisual";
import {
  isAttentionSyncStatus,
  ObjectSyncStateBadge,
} from "./ObjectSyncStateBadge";

afterEach(cleanup);

describe("renderSharedItemVisual", () => {
  test("renders a document's custom icon when assigned", () => {
    const { container } = render(
      renderSharedItemVisual(
        {
          avatarUrlByLocalId: {},
          row: {
            documentKind: "note",
            icon: "phosphor:rocket-launch",
            itemKind: "document",
            localId: "note-1",
            name: "Launch plan",
          },
        },
        "inline",
      ),
    );

    const icon = container.querySelector("svg[data-icon]");
    expect(icon?.getAttribute("data-icon")).toBe("phosphor:rocket-launch");
  });

  test("renders a photo-capable document's custom icon when it has no avatar photo", () => {
    const { container } = render(
      renderSharedItemVisual(
        {
          avatarUrlByLocalId: {},
          row: {
            documentKind: "contact",
            icon: "phosphor:star",
            itemKind: "document",
            localId: "contact-1",
            name: "Ada Lovelace",
          },
        },
        "inline",
      ),
    );

    expect(container.querySelector("img")).toBeNull();
    expect(
      container.querySelector("svg[data-icon]")?.getAttribute("data-icon"),
    ).toBe("phosphor:star");
  });

  test("avatar photo takes precedence over an assigned custom document icon", () => {
    const { container } = render(
      renderSharedItemVisual(
        {
          avatarUrlByLocalId: {
            "contact-1": "blob:https://example.test/ada-photo",
          },
          row: {
            documentKind: "contact",
            icon: "phosphor:star",
            itemKind: "document",
            localId: "contact-1",
            name: "Ada Lovelace",
          },
        },
        "inline",
      ),
    );

    const image = container.querySelector("img");
    expect(image?.getAttribute("src")).toBe(
      "blob:https://example.test/ada-photo",
    );
    expect(
      container.querySelector('svg[data-icon="phosphor:star"]'),
    ).toBeNull();
  });

  test("photo-capable document with no avatar and no custom icon keeps the default avatar silhouette", () => {
    const { container } = render(
      renderSharedItemVisual(
        {
          avatarUrlByLocalId: {},
          row: {
            documentKind: "contact",
            icon: null,
            itemKind: "document",
            localId: "contact-2",
            name: "Grace Hopper",
          },
        },
        "inline",
      ),
    );

    expect(container.querySelector(".document-avatar-fallback")).not.toBeNull();
    expect(container.querySelector("svg[data-icon]")).toBeNull();
  });

  test("renders rectangular thumbnails for image and pdf documents without a custom icon", () => {
    for (const [documentKind, size, expectedClass] of [
      ["image", "inline", "mini-app-item-thumb-image--inline"],
      ["pdf", "summary", "mini-app-item-thumb-image--summary"],
      ["pdf", "fill", null],
    ] as const) {
      const { container } = render(
        renderSharedItemVisual(
          {
            avatarUrlByLocalId: {
              "doc-1": "blob:https://example.test/thumb",
            },
            row: {
              documentKind,
              icon: null,
              itemKind: "document",
              localId: "doc-1",
              name: "file",
            },
          },
          size,
        ),
      );
      const image = container.querySelector("img.mini-app-item-thumb-image");
      expect(image?.getAttribute("src")).toBe(
        "blob:https://example.test/thumb",
      );
      expect(image?.getAttribute("draggable")).toBe("false");
      expect(image?.classList.contains("mini-app-item-thumb-image--pdf")).toBe(
        documentKind === "pdf",
      );
      expect(container.querySelector(".document-avatar")).toBeNull();
      if (expectedClass) {
        expect(image?.classList.contains(expectedClass)).toBe(true);
      }
      cleanup();
    }
  });

  test("falls back to the document kind icon or custom icon for image and pdf documents", () => {
    const missing = render(
      renderSharedItemVisual(
        {
          avatarUrlByLocalId: {},
          row: {
            documentKind: "pdf",
            icon: null,
            itemKind: "document",
            localId: "pdf-1",
            name: "manual.pdf",
          },
        },
        "inline",
      ),
    );
    expect(missing.container.querySelector("img")).toBeNull();
    expect(
      missing.container
        .querySelector("svg[data-icon]")
        ?.getAttribute("data-icon"),
    ).toBe("pdf");
    cleanup();

    const custom = render(
      renderSharedItemVisual(
        {
          avatarUrlByLocalId: {
            "img-1": "blob:https://example.test/photo-thumb",
          },
          row: {
            documentKind: "image",
            icon: "phosphor:star",
            itemKind: "document",
            localId: "img-1",
            name: "photo.jpg",
          },
        },
        "inline",
      ),
    );
    expect(custom.container.querySelector("img")).toBeNull();
    expect(
      custom.container
        .querySelector("svg[data-icon]")
        ?.getAttribute("data-icon"),
    ).toBe("phosphor:star");
    cleanup();

    const note = render(
      renderSharedItemVisual(
        {
          avatarUrlByLocalId: {
            "note-1": "blob:https://example.test/ignored",
          },
          row: {
            documentKind: "note",
            icon: null,
            itemKind: "document",
            localId: "note-1",
            name: "Notes",
          },
        },
        "inline",
      ),
    );
    expect(note.container.querySelector("img")).toBeNull();
  });

  test("falls back to the document kind icon when a thumbnail fails to decode and recovers on a new URL", () => {
    const row = {
      documentKind: "image" as const,
      icon: null,
      itemKind: "document" as const,
      localId: "heic-1",
      name: "IMG_0001.HEIC",
    };
    const view = render(
      renderSharedItemVisual(
        {
          avatarUrlByLocalId: {
            "heic-1": "blob:https://example.test/raw-heic",
          },
          row,
        },
        "inline",
      ),
    );
    const broken = view.container.querySelector(
      "img.mini-app-item-thumb-image",
    );
    expect(broken).toBeTruthy();
    if (broken) fireEvent.error(broken);

    expect(view.container.querySelector("img")).toBeNull();
    expect(
      view.container.querySelector("svg[data-icon]")?.getAttribute("data-icon"),
    ).toBe("image");

    view.rerender(
      renderSharedItemVisual(
        {
          avatarUrlByLocalId: {
            "heic-1": "blob:https://example.test/drawn-thumb",
          },
          row,
        },
        "inline",
      ),
    );
    const recovered = view.container.querySelector(
      "img.mini-app-item-thumb-image",
    );
    expect(recovered?.getAttribute("src")).toBe(
      "blob:https://example.test/drawn-thumb",
    );
  });

  test("renders any catalog icon assigned to a container", () => {
    const { container } = render(
      renderSharedItemVisual(
        {
          avatarUrlByLocalId: {},
          row: {
            icon: "phosphor:rocket-launch",
            itemKind: "container",
            name: "Launches",
          },
        },
        "inline",
      ),
    );

    const icon = container.querySelector("svg[data-icon]");
    expect(icon?.getAttribute("data-icon")).toBe("phosphor:rocket-launch");
    expect(icon?.getAttribute("data-container-icon")).toBe(
      "phosphor:rocket-launch",
    );
  });
});

describe("ObjectSyncStateBadge", () => {
  test("renders warning glyph for blocked status and danger glyph for error status", () => {
    const blocked = render(
      <ObjectSyncStateBadge
        online
        syncState={{
          ...syncedContainerDocumentObjectSyncState,
          category: "waiting",
          refusalCode: "two_factor_required",
          status: "blocked",
        }}
      />,
    );
    expect(
      blocked.container.querySelector(".sync-glyph--blocked"),
    ).toBeTruthy();
    expect(blocked.getByRole("img").getAttribute("title")).toContain(
      "Two-factor authentication required",
    );

    cleanup();
    const errored = render(
      <ObjectSyncStateBadge
        online
        syncState={{
          ...syncedContainerDocumentObjectSyncState,
          category: "access-lost",
          refusalCode: "write_access_denied",
          status: "error",
        }}
      />,
    );
    expect(errored.container.querySelector(".sync-glyph--error")).toBeTruthy();
    expect(errored.getByRole("img").getAttribute("title")).toContain(
      "Write access revoked",
    );
    expect(isAttentionSyncStatus("blocked")).toBe(true);
    expect(isAttentionSyncStatus("error")).toBe(true);
    expect(isAttentionSyncStatus("synced")).toBe(false);
    expect(isAttentionSyncStatus("pending")).toBe(false);
  });
});

test("only the viewer's own contact is called by who they are", () => {
  const nameOf = (localId: string, name: string) =>
    getSharedItemDisplayName({
      currentSelfContactLocalId: "contact-self",
      currentSigningFingerprint: "fingerprint-1",
      currentUserId: "user-self",
      row: { documentKind: "contact", itemKind: "document", localId, name },
    });
  expect(nameOf("contact-self", "user-self")).toContain("You");
  // Somebody shared their folder of contacts, with their own contact in it.
  expect(nameOf("contact-of-alice", "Untitled contact")).toBe(
    "Untitled contact",
  );
});
