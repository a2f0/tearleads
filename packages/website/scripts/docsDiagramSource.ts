/**
 * The source form of a docs/diagrams SVG. GitHub and the website's Markdown
 * pages show a diagram as an image, so the file carries its own <style> block.
 * This module writes that block from the sources the website's inline
 * rendering (DocsDiagram.astro) reads, so a diagram looks the same wherever it
 * appears:
 *
 * - class rules from src/styles/docsDiagram.css (the class vocabulary),
 * - color and font roles from siteDocsDiagramTheme (src/docsDiagram.ts), and
 * - token values from src/styles/tokens.css, light and dark.
 *
 * syncDocsDiagrams.ts applies it to every diagram; docs/diagrams/README.md
 * states the conventions it enforces.
 */
import {
  type DocsDiagramTheme,
  siteDocsDiagramTheme,
} from "../src/docsDiagram";

type Declaration = readonly [property: string, value: string];

/** What the standalone style is written from. */
export interface DiagramStyleSources {
  /** Class name to merged declarations, in stylesheet order. */
  readonly vocabulary: ReadonlyMap<string, readonly Declaration[]>;
  /** Site custom properties for the light theme. */
  readonly light: ReadonlyMap<string, string>;
  /** Site custom properties for the dark theme (light plus overrides). */
  readonly dark: ReadonlyMap<string, string>;
}

const vocabularySelector = /^\.docs-diagram \.([a-z-]+)$/;
const roleReference = /var\(--docs-diagram-([a-z-]+)\)/g;
const tokenReference = /var\((--[a-z0-9-]+)\)/g;

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function declarations(body: string): Declaration[] {
  return [...body.matchAll(/(--[a-z0-9-]+|[a-z-]+)\s*:\s*([^;]+);/g)].map(
    ([, property = "", value = ""]) => [
      property,
      value.replace(/\s+/g, " ").trim(),
    ],
  );
}

/** The custom properties of the top-level block with exactly this selector. */
function topLevelBlock(css: string, selector: string): Map<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = new RegExp(`^${escaped} \\{([^}]*)\\}`, "m").exec(css)?.[1];
  if (body === undefined) {
    throw new Error(`tokens.css has no top-level ${selector} block`);
  }
  return new Map(declarations(body).filter(([name]) => name.startsWith("--")));
}

/** The site's light and dark custom properties, from tokens.css. */
export function parseSiteTokens(tokensCss: string): {
  light: Map<string, string>;
  dark: Map<string, string>;
} {
  const css = stripComments(tokensCss);
  const light = topLevelBlock(css, "html:root");
  const dark = new Map([
    ...light,
    ...topLevelBlock(css, 'html:root[data-theme-scheme="dark"]'),
  ]);
  return { light, dark };
}

/** The diagram classes a selector list names, or [] for other rules. */
function vocabularyClasses(selectorList: string): string[] {
  const classes = selectorList
    .split(",")
    .map((selector) => vocabularySelector.exec(selector.trim())?.[1]);
  const named = classes.filter((name) => name !== undefined);
  if (named.length > 0 && named.length < classes.length) {
    throw new Error(
      `docsDiagram.css mixes diagram classes with other selectors: ${selectorList.trim()}`,
    );
  }
  return named;
}

/** Later declarations of a property replace earlier ones in place. */
function cascade(
  merged: readonly Declaration[],
  later: readonly Declaration[],
): Declaration[] {
  const result = [...merged];
  for (const declaration of later) {
    const at = result.findIndex(([property]) => property === declaration[0]);
    if (at === -1) result.push(declaration);
    else result[at] = declaration;
  }
  return result;
}

/**
 * Each class docsDiagram.css styles, with its declarations merged in cascade
 * order. Only unconditional rules whose selectors are all `.docs-diagram .x`
 * count; rules inside at-rules are dropped.
 */
export function parseDiagramVocabulary(
  docsDiagramCss: string,
): Map<string, Declaration[]> {
  const css = stripComments(docsDiagramCss)
    .replace(/@[a-z-]+[^;{]*;/g, "")
    .replace(/@[a-z-]+[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "");
  const vocabulary = new Map<string, Declaration[]>();
  for (const [, selectorList = "", body = ""] of css.matchAll(
    /([^{}]+)\{([^{}]*)\}/g,
  )) {
    for (const name of vocabularyClasses(selectorList)) {
      vocabulary.set(
        name,
        cascade(vocabulary.get(name) ?? [], declarations(body)),
      );
    }
  }
  return vocabulary;
}

export function loadDiagramStyleSources(
  tokensCss: string,
  docsDiagramCss: string,
): DiagramStyleSources {
  return {
    ...parseSiteTokens(tokensCss),
    vocabulary: parseDiagramVocabulary(docsDiagramCss),
  };
}

function resolveTokens(
  value: string,
  tokens: ReadonlyMap<string, string>,
  depth = 0,
): string {
  if (depth > 8) throw new Error(`Site token cycle in ${value}`);
  return value.replace(tokenReference, (_, name: string) => {
    const token = tokens.get(name);
    if (token === undefined) throw new Error(`Unknown site token ${name}`);
    return resolveTokens(token, tokens, depth + 1);
  });
}

/** A declaration value with its theme roles replaced by token values. */
function resolveRoles(
  value: string,
  tokens: ReadonlyMap<string, string>,
): string {
  return value.replace(roleReference, (_, kebab: string) => {
    const role = kebab.replace(/-([a-z])/g, (__, c: string) => c.toUpperCase());
    if (!Object.hasOwn(siteDocsDiagramTheme, role)) {
      throw new Error(
        `docsDiagram.css reads unknown role --docs-diagram-${kebab}`,
      );
    }
    return resolveTokens(
      siteDocsDiagramTheme[role as keyof DocsDiagramTheme],
      tokens,
    );
  });
}

function rule(name: string, list: readonly Declaration[]): string {
  return `.${name} { ${list.map(([p, v]) => `${p}: ${v};`).join(" ")} }`;
}

/** The classes a diagram's elements use, as written. */
function diagramClasses(svg: string): Set<string> {
  const classes = new Set<string>();
  for (const [, list = ""] of svg.matchAll(/\sclass="([^"]*)"/g)) {
    for (const name of list.split(/\s+/)) if (name !== "") classes.add(name);
  }
  return classes;
}

/**
 * The standalone <style> element for a diagram that uses `classes`: one rule
 * per used class in vocabulary order with light values, then a
 * prefers-color-scheme block with each color that differs in dark.
 */
export function standaloneDiagramStyle(
  classes: ReadonlySet<string>,
  sources: DiagramStyleSources,
  indent = "    ",
): string {
  const lightRules: string[] = [];
  const darkRules: string[] = [];
  for (const [name, list] of sources.vocabulary) {
    if (!classes.has(name)) continue;
    lightRules.push(
      rule(
        name,
        list.map(([p, v]) => [p, resolveRoles(v, sources.light)] as const),
      ),
    );
    const dark = list.flatMap(([p, v]) => {
      const value = resolveRoles(v, sources.dark);
      return value === resolveRoles(v, sources.light)
        ? []
        : [[p, value] as const];
    });
    if (dark.length > 0) darkRules.push(rule(name, dark));
  }
  return [
    `${indent}<style>`,
    ...lightRules.map((line) => `${indent}  ${line}`),
    ...(darkRules.length === 0
      ? []
      : [
          `${indent}  @media (prefers-color-scheme: dark) {`,
          ...darkRules.map((line) => `${indent}    ${line}`),
          `${indent}  }`,
        ]),
    `${indent}</style>`,
  ].join("\n");
}

/** The root font-family attribute value: the site's sans stack. */
function rootFontFamily(sources: DiagramStyleSources): string {
  return resolveRoles(
    "var(--docs-diagram-font-sans)",
    sources.light,
  ).replaceAll('"', "'");
}

/** The canonical id suffix for a marker body, by the arrowhead it draws. */
function markerName(body: string): string | undefined {
  if (/\sclass="arrowhead-key"/.test(body)) return "key-arrow";
  if (/\sclass="arrowhead"/.test(body)) return "arrow";
  return undefined;
}

/** `base`, or `base-2`, `base-3`, and so on when that id is taken. */
function freeId(base: string, taken: ReadonlySet<string>): string {
  let candidate = base;
  for (let n = 2; taken.has(candidate); n++) candidate = `${base}-${n}`;
  return candidate;
}

/**
 * The first marker drawing each arrowhead class becomes `<stem>-arrow` or
 * `<stem>-key-arrow`; any other id, including a second marker of the same
 * kind, gains the `<stem>-` prefix. Ids stay unique when several diagrams
 * share one page.
 */
function idRenames(svg: string, stem: string): Map<string, string> {
  const renames = new Map<string, string>();
  for (const [, id = "", body = ""] of svg.matchAll(
    /<marker\b[^>]*\sid="([^"]+)"[^>]*>([\s\S]*?)<\/marker>/g,
  )) {
    const name = markerName(body);
    const canonical = `${stem}-${name}`;
    const claimed = [...renames.values()].includes(canonical);
    if (name !== undefined && !claimed) renames.set(id, canonical);
  }
  const ids = [...svg.matchAll(/\sid="([^"]+)"/g)].map(([, id = ""]) => id);
  for (const id of ids) {
    if (renames.has(id) || id.startsWith(`${stem}-`)) continue;
    renames.set(
      id,
      freeId(`${stem}-${id}`, new Set([...ids, ...renames.values()])),
    );
  }
  for (const [from, to] of renames) if (from === to) renames.delete(from);
  return renames;
}

function renameIds(svg: string, renames: ReadonlyMap<string, string>): string {
  if (renames.size === 0) return svg;
  const rename = (_: string, before: string, id: string, after: string) =>
    before + (renames.get(id) ?? id) + after;
  return svg
    .replace(/(\sid=")([^"]+)(")/g, rename)
    .replace(/(url\(#)([^)]+)(\))/g, rename)
    .replace(/(\s(?:xlink:)?href="#)([^"]+)(")/g, rename);
}

function withStyle(svg: string, sources: DiagramStyleSources): string {
  const classes = diagramClasses(svg);
  const existing = /^([ \t]*)<style\b[^>]*>[\s\S]*?<\/style>/m.exec(svg);
  if (existing) {
    const style = standaloneDiagramStyle(classes, sources, existing[1] ?? "");
    return svg.replace(existing[0], () => style);
  }
  const defsEnd = /^([ \t]*)<\/defs>/m.exec(svg);
  if (defsEnd) {
    const indent = defsEnd[1] ?? "";
    const style = standaloneDiagramStyle(classes, sources, `${indent}  `);
    return svg.replace(defsEnd[0], () => `${style}\n${defsEnd[0]}`);
  }
  const anchor = /<\/desc>/.exec(svg) ?? /<\/title>/.exec(svg);
  if (!anchor) return svg;
  const style = standaloneDiagramStyle(classes, sources, "    ");
  const at = anchor.index + anchor[0].length;
  return `${svg.slice(0, at)}\n  <defs>\n${style}\n  </defs>${svg.slice(at)}`;
}

/** A diagram rewritten to the conventions; idempotent. */
export function normalizeDocsDiagram(
  svg: string,
  stem: string,
  sources: DiagramStyleSources,
): string {
  const fontFamily = rootFontFamily(sources);
  const rooted = svg.replace(/<svg\b[^>]*>/, (root) =>
    /\sfont-family="/.test(root)
      ? root.replace(/\sfont-family="[^"]*"/, ` font-family="${fontFamily}"`)
      : root.replace(/>$/, ` font-family="${fontFamily}">`),
  );
  return withStyle(renameIds(rooted, idRenames(rooted, stem)), sources);
}

const presentationAttributes = new Set([
  "fill",
  "stroke",
  "stroke-width",
  "stroke-dasharray",
  "style",
  "color",
  "opacity",
  "fill-opacity",
  "stroke-opacity",
  "stop-color",
  "font-size",
  "font-weight",
  "font-style",
  "font-family",
  "font-variant",
  "letter-spacing",
  "text-decoration",
  "stroke-linecap",
  "stroke-linejoin",
]);

function rootProblems(svg: string): string[] {
  const root = /<svg\b[^>]*>/.exec(svg)?.[0] ?? "";
  const viewBox = /\sviewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(root);
  if (!viewBox) return ['the root <svg> needs viewBox="0 0 <width> <height>"'];
  const [, width, height] = viewBox;
  const problems: string[] = [];
  if (
    /\swidth="([^"]*)"/.exec(root)?.[1] !== width ||
    /\sheight="([^"]*)"/.exec(root)?.[1] !== height
  ) {
    problems.push(
      "the root <svg> width and height must equal its viewBox size",
    );
  }
  const first = /<rect\b[^>]*>/.exec(svg)?.[0] ?? "";
  const attribute = (name: string) =>
    new RegExp(`\\s${name}="([^"]*)"`).exec(first)?.[1];
  if (
    !/\sclass="canvas"/.test(first) ||
    attribute("width") !== width ||
    attribute("height") !== height ||
    (attribute("x") ?? "0") !== "0" ||
    (attribute("y") ?? "0") !== "0"
  ) {
    problems.push(
      `draw a full-size <rect width="${width}" height="${height}" class="canvas"/> first`,
    );
  }
  return problems;
}

/** Color, line, and type set on an element instead of through a class. */
function attributeProblems(svg: string): string[] {
  const problems: string[] = [];
  for (const [, element = "", attributes = ""] of svg.matchAll(
    /<([a-zA-Z]+)\b([^>]*)>/g,
  )) {
    if (/\s[a-zA-Z:-]+='/.test(attributes)) {
      problems.push(`<${element}> quotes an attribute with '; use "`);
    }
    for (const [, name = ""] of attributes.matchAll(/\s([a-zA-Z:-]+)=["']/g)) {
      if (!presentationAttributes.has(name)) continue;
      if (element === "svg" && name === "font-family") continue;
      problems.push(
        `<${element}> sets ${name}= directly; style it through a class`,
      );
    }
  }
  return problems;
}

/** Convention breaks the normalizer cannot repair. */
export function docsDiagramProblems(
  svg: string,
  sources: DiagramStyleSources,
): string[] {
  const problems = rootProblems(svg);
  if (!/^<svg\b[^>]*\sxmlns="http:\/\/www\.w3\.org\/2000\/svg"/.test(svg)) {
    problems.push('the root <svg> needs xmlns="http://www.w3.org/2000/svg"');
  }
  if (!/<title>[^<]+<\/title>/.test(svg)) {
    problems.push("add a <title>: it is the diagram's accessible name");
  }
  if ((svg.match(/<style\b/g) ?? []).length > 1) {
    problems.push("keep one <style> element");
  }
  problems.push(...attributeProblems(svg));
  const unknown = [...diagramClasses(svg)].filter(
    (name) => !sources.vocabulary.has(name),
  );
  if (unknown.length > 0) {
    problems.push(
      `classes outside the vocabulary in docsDiagram.css: ${unknown.join(", ")}`,
    );
  }
  const ids = [...svg.matchAll(/\sid="([^"]+)"/g)].map(([, id]) => id);
  const repeated = ids.filter((id, at) => ids.indexOf(id) !== at);
  if (repeated.length > 0) {
    problems.push(`ids must be unique: ${[...new Set(repeated)].join(", ")}`);
  }
  return [...new Set(problems)];
}
