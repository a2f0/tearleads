import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { renderSharedItemVisual } from "./itemVisual";

afterEach(cleanup);

describe("renderSharedItemVisual", () => {
  test("renders a document's custom bundled icon when assigned", () => {
    const { container } = render(
      renderSharedItemVisual(
        {
          avatarUrlByLocalId: {},
          row: {
            documentKind: "note",
            icon: "rocket-launch",
            itemKind: "document",
            localId: "note-1",
            name: "Launch plan",
          },
        },
        "inline",
      ),
    );

    const icon = container.querySelector("svg[data-icon]");
    expect(icon?.getAttribute("data-icon")).toBe("rocket-launch");
  });

  test("renders a photo-capable document's custom icon when it has no avatar photo", () => {
    const { container } = render(
      renderSharedItemVisual(
        {
          avatarUrlByLocalId: {},
          row: {
            documentKind: "contact",
            icon: "star",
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
    ).toBe("star");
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
            icon: "star",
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
    expect(container.querySelector('svg[data-icon="star"]')).toBeNull();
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

  test("renders any bundled Phosphor icon assigned to a container", () => {
    const { container } = render(
      renderSharedItemVisual(
        {
          avatarUrlByLocalId: {},
          row: {
            icon: "rocket-launch",
            itemKind: "container",
            name: "Launches",
          },
        },
        "inline",
      ),
    );

    const icon = container.querySelector("svg[data-icon]");
    expect(icon?.getAttribute("data-icon")).toBe("rocket-launch");
    expect(icon?.getAttribute("data-container-icon")).toBe("rocket-launch");
  });
});
