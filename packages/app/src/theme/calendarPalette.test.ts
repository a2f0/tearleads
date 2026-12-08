import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CALENDAR_COLORS } from "@tearleads/app-domain/document-types/calendar/calendarColors";
import { APP_THEMES } from "./themes";

const uiSource = join(import.meta.dir, "../../../ui/src");

type Declarations = ReadonlyMap<string, string>;

// Collects custom-property declarations per theme id; the bare `:root` block
// is Light, as in the token sheets themselves.
function themeBlocks(...files: string[]): Map<string, Map<string, string>> {
  const blocks = new Map<string, Map<string, string>>();
  for (const file of files) {
    const css = readFileSync(join(uiSource, file), "utf8");
    for (const block of css.matchAll(
      /:root(?:\[data-theme="([a-z]+)"\])?\s*\{([^}]*)\}/gu,
    )) {
      const themeId = block[1] ?? "light";
      const declarations = blocks.get(themeId) ?? new Map<string, string>();
      for (const declaration of (block[2] ?? "").matchAll(
        /(--[a-z0-9-]+):\s*([^;]+);/gu,
      )) {
        declarations.set(declaration[1] ?? "", (declaration[2] ?? "").trim());
      }
      blocks.set(themeId, declarations);
    }
  }
  return blocks;
}

function relativeLuminance(hex: string): number {
  const digits = hex.replace("#", "");
  const full =
    digits.length === 3
      ? [...digits].map((digit) => digit + digit).join("")
      : digits;
  const [r = 0, g = 0, b = 0] = [0, 2, 4].map((offset) => {
    const channel = Number.parseInt(full.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(first: string, second: string): number {
  const [lighter, darker] = [
    relativeLuminance(first),
    relativeLuminance(second),
  ].sort((a, b) => b - a);
  return ((lighter ?? 0) + 0.05) / ((darker ?? 0) + 0.05);
}

function hexValue(declarations: Declarations, token: string): string {
  const value = declarations.get(token);
  expect(value, `${token} is declared`).toMatch(
    /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/u,
  );
  return value ?? "";
}

const palette = themeBlocks("styles.calendar.css");
const surfaces = themeBlocks("styles.css", "styles.dusk.css");
const fillTokens = CALENDAR_COLORS.map((option) =>
  option.cssVar.replace(/^var\((--[a-z-]+)\)$/u, "$1"),
);

describe("calendar palette", () => {
  test("every theme declares its own fills and event text", () => {
    for (const token of fillTokens) {
      expect(token).toMatch(/^--calendar-color-[a-z]+$/u);
    }
    for (const theme of APP_THEMES) {
      const declarations = palette.get(theme.id);
      expect(declarations, `${theme.id} has a palette block`).toBeDefined();
      for (const token of [...fillTokens, "--calendar-event-text"]) {
        hexValue(declarations ?? new Map(), token);
      }
    }
  });

  test("event text reads on every fill, and fills stand off the surfaces", () => {
    for (const theme of APP_THEMES) {
      const declarations = palette.get(theme.id) ?? new Map();
      const themeSurfaces = surfaces.get(theme.id) ?? new Map();
      const text = hexValue(declarations, "--calendar-event-text");
      for (const token of fillTokens) {
        const fill = hexValue(declarations, token);
        expect(contrast(fill, text)).toBeGreaterThanOrEqual(4.5);
        for (const surface of ["--color-light", "--color-muted"]) {
          const surfaceColor = hexValue(themeSurfaces, surface);
          expect(contrast(fill, surfaceColor)).toBeGreaterThanOrEqual(3);
        }
      }
    }
  });

  test("date overlays alias palette fills so they follow the theme", () => {
    const light = palette.get("light") ?? new Map();
    for (const overlay of ["expiration", "birthday", "todo-due"]) {
      const value = light.get(`--calendar-overlay-${overlay}`) ?? "";
      expect(fillTokens.map((token) => `var(${token})`)).toContain(value);
    }
  });
});
