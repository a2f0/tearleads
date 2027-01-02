import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { CalendarHeaderFields } from "./CalendarDocumentParts";

const structuredDocumentCss = [
  readFileSync(
    join(import.meta.dir, "../shared/structured/StructuredDocument.css"),
    "utf8",
  ),
  readFileSync(
    join(import.meta.dir, "../shared/structured/StructuredDocumentFields.css"),
    "utf8",
  ),
].join("\n");
const calendarDocumentCss = readFileSync(
  join(import.meta.dir, "CalendarDocument.css"),
  "utf8",
);

const tokenOverrides = `
:root {
  --control-height: 32px;
  --app-radius-control: 4px;
  --space-sm: 8px;
}
`;

const addedStyles: HTMLStyleElement[] = [];

function clearAddedStyles(): void {
  while (addedStyles.length > 0) {
    addedStyles.pop()?.remove();
  }
}

function addStyles(...sheets: string[]): void {
  for (const sheet of sheets) {
    const style = document.createElement("style");
    style.textContent = sheet;
    document.head.append(style);
    addedStyles.push(style);
  }
}

afterEach(() => {
  cleanup();
  clearAddedStyles();
});

describe("CalendarHeaderFields color picker styles", () => {
  test("Explorer edit mode keeps color swatches circular while styling text fields", () => {
    addStyles(tokenOverrides, structuredDocumentCss, calendarDocumentCss);

    const view = render(
      <CalendarHeaderFields
        disabled={false}
        fields={{
          calendarName: "Family",
          color: "green",
          description: "",
          timeZone: "America/New_York",
        }}
        isEditing
        onChange={() => {}}
      />,
    );

    const picker = view.getByRole("radiogroup", { name: "Calendar color" });
    expect(getComputedStyle(picker).minHeight).toBe("32px");

    const swatches = view.getAllByRole("radio");
    expect(swatches).toHaveLength(8);
    for (const swatch of swatches) {
      const computed = getComputedStyle(swatch);
      // Avoid pinning happy-dom's rem-to-px conversion of `1.5rem`: assert a
      // square, non-stretched circular swatch without text-field chrome.
      expect(computed.width).not.toBe("");
      expect(computed.width).not.toBe("100%");
      expect(computed.width).toBe(computed.height);
      expect(computed.borderRadius).toBe("999px");
      expect(computed.padding).toBe("0px");
      expect(computed.minHeight).not.toBe("32px");
    }

    const nameInput = view.getByRole("textbox", { name: "Calendar Name" });
    const nameComputed = getComputedStyle(nameInput);
    expect(nameComputed.width).toBe("100%");
    expect(nameComputed.minHeight).toBe("32px");
    expect(nameComputed.borderRadius).toBe("4px");
  });

  test("swatches remain circular regardless of stylesheet load order", () => {
    for (const sheets of [
      [tokenOverrides, structuredDocumentCss, calendarDocumentCss],
      [tokenOverrides, calendarDocumentCss, structuredDocumentCss],
    ]) {
      clearAddedStyles();
      cleanup();
      addStyles(...sheets);

      const view = render(
        <CalendarHeaderFields
          disabled={false}
          fields={{
            calendarName: "Family",
            color: "blue",
            description: "",
            timeZone: "",
          }}
          isEditing
          onChange={() => {}}
        />,
      );

      const [firstSwatch] = view.getAllByRole("radio");
      if (!firstSwatch) {
        throw new Error("Expected at least one color swatch.");
      }
      const computed = getComputedStyle(firstSwatch);
      expect(computed.width).not.toBe("");
      expect(computed.width).not.toBe("100%");
      expect(computed.width).toBe(computed.height);
      expect(computed.borderRadius).toBe("999px");
      expect(computed.minHeight).not.toBe("32px");
    }
  });
});
