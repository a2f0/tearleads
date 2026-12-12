import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  type DiagramStyleSources,
  docsDiagramProblems,
  loadDiagramStyleSources,
  normalizeDocsDiagram,
  parseDiagramVocabulary,
  parseSiteTokens,
  standaloneDiagramStyle,
} from "./docsDiagramSource";

const tokensCss = `
/* Light tokens */
html:root {
  color-scheme: light;
  --site-surface: #ffffff;
  --site-ink: #111111;
  --site-gray: #555555;
  --site-ink-2: var(--site-gray);
  --site-font-sans:
    ui-sans-serif, "Segoe UI", sans-serif;
}

@media (min-width: 700px) {
  html:root {
    --site-surface: #fafafa;
  }
}

html:root[data-theme-scheme="dark"] {
  --site-surface: #222222;
  --site-ink: #eeeeee;
  --site-gray: #aaaaaa;
}
`;

const vocabularyCss = `
/* .docs-diagram .ghost { fill: red; } */
.docs-diagram {
  margin: 0;
}

.docs-diagram .canvas {
  fill: var(--docs-diagram-canvas);
}

.docs-diagram .name,
.docs-diagram .meta {
  font-size: 12px;
}

.docs-diagram .name {
  fill: var(--docs-diagram-ink);
  font-size: 14px;
  font-weight: 600;
}

.docs-diagram .meta {
  fill: var(--docs-diagram-ink-muted);
}

.docs-diagram .arrowhead {
  fill: var(--docs-diagram-ink-muted);
}

@media print {
  .docs-diagram .canvas {
    fill: white;
  }
}
`;

const sources: DiagramStyleSources = loadDiagramStyleSources(
  tokensCss,
  vocabularyCss,
);

const sample = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" viewBox="0 0 200 100" font-family="Arial">
  <title>Sample</title>
  <defs>
    <marker id="arrow" viewBox="0 0 10 10"><path d="M0,0 L10,5 L0,10 z" class="arrowhead"/></marker>
    <style>
      .canvas { fill: #fff; }
    </style>
  </defs>
  <rect width="200" height="100" class="canvas"/>
  <text id="label" x="8" y="20" class="name">Name</text>
  <path d="M0 0 H10" class="meta" marker-end="url(#arrow)"/>
  <use href="#label"/>
</svg>
`;

describe("parseSiteTokens", () => {
  test("reads the top-level light block and layers dark overrides on it", () => {
    const { light, dark } = parseSiteTokens(tokensCss);
    expect(light.get("--site-surface")).toBe("#ffffff");
    expect(light.get("--site-font-sans")).toBe(
      'ui-sans-serif, "Segoe UI", sans-serif',
    );
    expect(light.has("color-scheme")).toBe(false);
    expect(dark.get("--site-surface")).toBe("#222222");
    expect(dark.get("--site-ink-2")).toBe("var(--site-gray)");
  });

  test("fails when a theme block is missing", () => {
    expect(() => parseSiteTokens("html:root { --a: 1; }")).toThrow(
      'data-theme-scheme="dark"',
    );
  });
});

describe("parseDiagramVocabulary", () => {
  test("merges each class's unconditional rules in cascade order", () => {
    const vocabulary = parseDiagramVocabulary(vocabularyCss);
    expect([...vocabulary.keys()]).toEqual([
      "canvas",
      "name",
      "meta",
      "arrowhead",
    ]);
    expect(vocabulary.get("name")).toEqual([
      ["font-size", "14px"],
      ["fill", "var(--docs-diagram-ink)"],
      ["font-weight", "600"],
    ]);
    expect(vocabulary.get("canvas")).toEqual([
      ["fill", "var(--docs-diagram-canvas)"],
    ]);
  });

  test("skips at-rules without a block", () => {
    const vocabulary = parseDiagramVocabulary(
      `@import "x.css";\n@layer a, b;\n${vocabularyCss}`,
    );
    expect([...vocabulary.keys()]).toEqual([
      "canvas",
      "name",
      "meta",
      "arrowhead",
    ]);
  });

  test("rejects a rule that mixes diagram classes with other selectors", () => {
    expect(() =>
      parseDiagramVocabulary(".docs-diagram .box, .other { fill: red; }"),
    ).toThrow("mixes");
  });
});

describe("standaloneDiagramStyle", () => {
  test("writes light values, then the colors that change in dark", () => {
    expect(
      standaloneDiagramStyle(new Set(["meta", "canvas", "name"]), sources, ""),
    ).toBe(
      [
        "<style>",
        "  .canvas { fill: #ffffff; }",
        "  .name { font-size: 14px; fill: #111111; font-weight: 600; }",
        "  .meta { font-size: 12px; fill: #555555; }",
        "  @media (prefers-color-scheme: dark) {",
        "    .canvas { fill: #222222; }",
        "    .name { fill: #eeeeee; }",
        "    .meta { fill: #aaaaaa; }",
        "  }",
        "</style>",
      ].join("\n"),
    );
  });

  test("rejects a role the site theme does not define", () => {
    const broken = loadDiagramStyleSources(
      tokensCss,
      ".docs-diagram .box { fill: var(--docs-diagram-nope); }",
    );
    expect(() => standaloneDiagramStyle(new Set(["box"]), broken)).toThrow(
      "--docs-diagram-nope",
    );
  });
});

describe("normalizeDocsDiagram", () => {
  const normalized = normalizeDocsDiagram(sample, "sample", sources);

  test("rewrites the style block for the classes the diagram uses", () => {
    expect(normalized).toContain(
      `    <style>\n      .canvas { fill: #ffffff; }\n      .name {`,
    );
    expect(normalized).toContain("      .arrowhead { fill: #555555; }");
    expect(normalized).not.toContain("#fff;");
  });

  test("sets the site font stack on the root element", () => {
    expect(normalized).toContain(
      `font-family="ui-sans-serif, 'Segoe UI', sans-serif">`,
    );
  });

  test("names ids after the file and follows every reference", () => {
    expect(normalized).toContain('<marker id="sample-arrow"');
    expect(normalized).toContain('marker-end="url(#sample-arrow)"');
    expect(normalized).toContain('<text id="sample-label"');
    expect(normalized).toContain('<use href="#sample-label"/>');
  });

  test("is idempotent", () => {
    expect(normalizeDocsDiagram(normalized, "sample", sources)).toBe(
      normalized,
    );
  });

  test("adds a style block when the diagram has none", () => {
    const bare = sample.replace(/\s*<style>[\s\S]*<\/style>/, "");
    expect(normalizeDocsDiagram(bare, "sample", sources)).toBe(normalized);
  });

  test("names a key marker after its arrowhead", () => {
    const keyed = sample.replace('class="arrowhead"', 'class="arrowhead-key"');
    const out = normalizeDocsDiagram(
      keyed,
      "sample",
      loadDiagramStyleSources(
        tokensCss,
        `${vocabularyCss}\n.docs-diagram .arrowhead-key { fill: var(--docs-diagram-ink); }`,
      ),
    );
    expect(out).toContain('<marker id="sample-key-arrow"');
    expect(out).toContain('marker-end="url(#sample-key-arrow)"');
  });

  test("adds defs after the description when there are none", () => {
    const bare = sample
      .replace(/\s*<defs>[\s\S]*<\/defs>/, "")
      .replace(
        "<title>Sample</title>",
        "<title>Sample</title>\n  <desc>D</desc>",
      );
    const out = normalizeDocsDiagram(bare, "sample", sources);
    expect(out).toContain("<desc>D</desc>\n  <defs>\n    <style>");
  });

  test("never renames two ids to the same one", () => {
    const clash = sample
      .replace('<marker id="arrow"', '<marker id="back"')
      .replace("url(#arrow)", "url(#back)")
      .replace('id="label"', 'id="arrow"')
      .replace('href="#label"', 'href="#arrow"');
    const out = normalizeDocsDiagram(clash, "sample", sources);
    expect(out).toContain('<marker id="sample-arrow"');
    expect(out).toContain('<text id="sample-arrow-2"');
    expect(out).toContain('<use href="#sample-arrow-2"/>');
    expect(docsDiagramProblems(out, sources)).toEqual([]);
  });

  test("keeps a second marker of the same kind distinct", () => {
    const twin = sample.replace(
      "</marker>",
      '</marker>\n    <marker id="back" orient="auto-start-reverse"><path d="M0,0" class="arrowhead"/></marker>',
    );
    const out = normalizeDocsDiagram(twin, "sample", sources);
    expect(out).toContain('<marker id="sample-arrow"');
    expect(out).toContain('<marker id="sample-back"');
    expect(normalizeDocsDiagram(out, "sample", sources)).toBe(out);
    expect(docsDiagramProblems(out, sources)).toEqual([]);
  });
});

describe("docsDiagramProblems", () => {
  test("accepts a normalized diagram", () => {
    expect(
      docsDiagramProblems(
        normalizeDocsDiagram(sample, "sample", sources),
        sources,
      ),
    ).toEqual([]);
  });

  test("reports what the normalizer cannot repair", () => {
    const broken = sample
      .replace("<title>Sample</title>", "")
      .replace('width="200"', 'width="300"')
      .replace('class="name"', 'class="name fancy" fill="#f00"')
      .replace('class="canvas"', 'class="meta"')
      .replace('id="label"', 'id="arrow"');
    expect(docsDiagramProblems(broken, sources)).toEqual([
      "the root <svg> width and height must equal its viewBox size",
      'draw a full-size <rect width="200" height="100" class="canvas"/> first',
      "add a <title>: it is the diagram's accessible name",
      "<text> sets fill= directly; style it through a class",
      "classes outside the vocabulary in docsDiagram.css: fancy",
      "ids must be unique: arrow",
    ]);
  });

  test("reads every attribute of a tag, the root's included", () => {
    const normalized = normalizeDocsDiagram(sample, "sample", sources);
    const colored = normalized
      .replace(/(<svg\b[^>]*)>/, '$1 fill="#f00">')
      .replace('class="meta"', 'class="meta" stroke="#000" opacity="0.5"');
    expect(docsDiagramProblems(colored, sources)).toEqual([
      "<svg> sets fill= directly; style it through a class",
      "<path> sets stroke= directly; style it through a class",
      "<path> sets opacity= directly; style it through a class",
    ]);
  });

  test("rejects single-quoted attributes, which the checks would miss", () => {
    const normalized = normalizeDocsDiagram(sample, "sample", sources);
    const quoted = normalized.replace(
      'class="meta"',
      "class='meta' fill='#f00'",
    );
    expect(docsDiagramProblems(quoted, sources)).toEqual([
      `<path> quotes an attribute with '; use "`,
      "<path> sets fill= directly; style it through a class",
    ]);
  });

  test("wants the SVG namespace on the root", () => {
    const normalized = normalizeDocsDiagram(sample, "sample", sources);
    const bare = normalized.replace(' xmlns="http://www.w3.org/2000/svg"', "");
    expect(docsDiagramProblems(bare, sources)).toEqual([
      'the root <svg> needs xmlns="http://www.w3.org/2000/svg"',
    ]);
  });

  test("wants the canvas drawn first and full size", () => {
    const normalized = normalizeDocsDiagram(sample, "sample", sources);
    const late = normalized.replace(
      '<rect width="200" height="100" class="canvas"/>',
      '<rect x="4" width="200" height="100" class="canvas"/>',
    );
    expect(docsDiagramProblems(late, sources)).toEqual([
      'draw a full-size <rect width="200" height="100" class="canvas"/> first',
    ]);
  });
});

describe("the website's own sources", () => {
  const websiteRoot = resolve(import.meta.dir, "..");
  const read = (path: string) => Bun.file(resolve(websiteRoot, path)).text();

  test("resolve every class to the site's light and dark tokens", async () => {
    const tokens = await read("src/styles/tokens.css");
    const site = loadDiagramStyleSources(
      tokens,
      await read("src/styles/docsDiagram.css"),
    );
    const { light, dark } = parseSiteTokens(tokens);
    const style = standaloneDiagramStyle(new Set(site.vocabulary.keys()), site);
    expect(style).toContain(
      `.canvas { fill: ${light.get("--site-surface")}; }`,
    );
    expect(style).toContain(`.canvas { fill: ${dark.get("--site-surface")}; }`);
    expect(style).not.toContain("var(");
    expect(site.vocabulary.size).toBeGreaterThan(20);
  });
});
