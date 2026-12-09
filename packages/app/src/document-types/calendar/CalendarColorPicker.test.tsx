import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { CalendarHeaderFields } from "./CalendarDocumentParts";

const structuredDocumentCss = readFileSync(
  join(import.meta.dir, "../shared/StructuredDocument.css"),
  "utf8",
);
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

afterEach(() => {
  cleanup();
  document.head.replaceChildren();
});

describe("CalendarHeaderFields color picker styles", () => {
  test("Explorer edit mode keeps color swatches circular while styling text fields", () => {
    const style = document.createElement("style");
    style.textContent = `${tokenOverrides}\n${structuredDocumentCss}\n${calendarDocumentCss}`;
    document.head.append(style);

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
      expect(computed.width).toBe("24px");
      expect(computed.height).toBe("24px");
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

  test("swatches remain circular even when CalendarDocument.css loads before StructuredDocument.css", () => {
    const style = document.createElement("style");
    style.textContent = `${tokenOverrides}\n${calendarDocumentCss}\n${structuredDocumentCss}`;
    document.head.append(style);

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
    expect(computed.width).toBe("24px");
    expect(computed.height).toBe("24px");
    expect(computed.borderRadius).toBe("999px");
  });
});
