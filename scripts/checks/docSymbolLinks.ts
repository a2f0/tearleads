import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import {
  type DocLinkIssue,
  linkDestination,
  type RepositoryFiles,
  repositorySlug,
} from "./docLinks";
import {
  type CodeSpan,
  inlineTargetAt,
  type MarkdownLine,
  proseLines,
} from "./markdownScan";

/**
 * A link whose text is one code span naming a declaration, such as
 * [`ReconciliationHost`](../src/sync/reconciliation/serviceTypes.ts), claims
 * that its target declares the name. The path check alone still passes after
 * the declaration is renamed or moved while its old file stays, so the target
 * must declare the name at its top level, within the linked lines when the
 * link names some. Text naming the file itself (`serviceTypes.ts`, or
 * `serviceTypes` for that file) is a file link, and dotted text
 * (`runtime.organizations`) names a member, so neither is checked. Only inline
 * links to TypeScript and JavaScript sources are read.
 */

const sourceFilePattern = /\.[cm]?[jt]sx?$/;
// `Name`, or a call such as `Name(execSql, now)`.
const symbolTextPattern = /^([A-Za-z_$][\w$]*)(?:\([^()]*\))?$/;

export interface SymbolLink {
  readonly line: number;
  /** The destination's span on its line, angle brackets included. */
  readonly start: number;
  readonly end: number;
  readonly name: string;
  readonly target: string;
  /** The repository path the destination resolves to. */
  readonly path: string;
  /** The `#L<a>-L<b>` range the destination names, if any. */
  readonly lines: readonly [number, number] | null;
}

export type SourceReader = (path: string) => string;

/** Reads each repository file once. */
export function sourceReader(root: string): SourceReader {
  const cache = new Map<string, string>();
  return (path) => {
    let source = cache.get(path);
    if (source === undefined) {
      source = readFileSync(join(root, path), "utf8");
      cache.set(path, source);
    }
    return source;
  };
}

export function findSymbolLinks(
  repo: RepositoryFiles,
  document: string,
  source: string,
): SymbolLink[] {
  return proseLines(source).flatMap((line) =>
    line.codeSpans.flatMap((span) => {
      const link = symbolLinkAt(repo, document, line, span);
      return link === null ? [] : [link];
    }),
  );
}

/** The symbol link whose whole text is `span`, if it is one. */
function symbolLinkAt(
  repo: RepositoryFiles,
  document: string,
  line: MarkdownLine,
  span: CodeSpan,
): SymbolLink | null {
  // `[` opens the link text; `![` is an image and `\[` a literal bracket.
  if (
    line.text[span.start - 1] !== "[" ||
    /[!\\]/.test(line.text[span.start - 2] ?? "")
  ) {
    return null;
  }
  const name = symbolTextPattern.exec(span.content)?.[1];
  const destination = inlineTargetAt(line.masked, span.end);
  if (name === undefined || destination === null) return null;
  const resolved = linkDestination(document, destination.target);
  if (resolved.kind !== "path") return null;
  const path = resolved.path.replace(/\/+$/, "");
  // `a` linking a.ts names the file; `a()` names the function in it.
  const isSymbolTarget =
    repo.files.has(path) &&
    sourceFilePattern.test(path) &&
    posix.basename(path).split(".")[0] !== span.content;
  return isSymbolTarget
    ? {
        line: line.number,
        start: destination.start,
        end: destination.end,
        name,
        target: destination.target,
        path,
        lines: lineRange(resolved.fragment),
      }
    : null;
}

function lineRange(fragment: string | undefined): [number, number] | null {
  const match = /^L(\d+)(?:C\d+)?(?:-L(\d+)(?:C\d+)?)?$/.exec(fragment ?? "");
  if (match === null) return null;
  const first = Number(match[1]);
  return [first, Number(match[2] ?? first)];
}

/**
 * One-based lines on which `source` declares `name` at top level, or exports
 * it from an `export { … }` list (a barrel re-exporting it is a fine link
 * target) unless `exportLists` is false.
 */
export function declarationLines(
  source: string,
  name: string,
  exportLists = true,
): number[] {
  if (!source.includes(name)) return [];
  const id = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declaration = new RegExp(
    String.raw`^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:interface|type|class|(?:const\s+)?enum|namespace|function(?:\s*\*\s*|\s+)|const|let|var)\s*(?<![\w$])${id}(?![\w$])`,
    "gm",
  );
  const offsets = [...source.matchAll(declaration)].map((match) => match.index);
  if (exportLists) offsets.push(...exportListOffsets(source, name));
  return offsets
    .map((offset) => source.slice(0, offset).split("\n").length)
    .sort((left, right) => left - right);
}

/**
 * Offsets of `name` where an `export { … }` list exports it: `name` or
 * `local as name`, not the local side of `name as other`.
 */
function exportListOffsets(source: string, name: string): number[] {
  const offsets: number[] = [];
  for (const list of source.matchAll(/^export\s+(?:type\s+)?\{([^}]*)\}/dgm)) {
    const [start = 0] = list.indices?.[1] ?? [];
    // Blank the list's comments to spaces so offsets still index `source`.
    const entries = (list[1] ?? "").replace(
      /\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
      (comment) => comment.replace(/[^\n]/g, " "),
    );
    for (const entry of entries.matchAll(
      /(?:^|,)\s*(?:type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?/dg,
    )) {
      const group = entry[2] === undefined ? 1 : 2;
      const offset = entry.indices?.[group]?.[0];
      if (entry[group] === name && offset !== undefined) {
        offsets.push(start + offset);
      }
    }
  }
  return offsets;
}

/**
 * Tracked sources other than `except` that declare `name` at top level, not
 * counting barrels that only re-export it.
 */
function declaringFiles(
  repo: RepositoryFiles,
  name: string,
  read: SourceReader,
  except: string,
): string[] {
  return [...repo.files]
    .filter(
      (file) =>
        file !== except &&
        sourceFilePattern.test(file) &&
        declarationLines(read(file), name, false).length > 0,
    )
    .sort();
}

function symbolLinkProblem(
  repo: RepositoryFiles,
  link: SymbolLink,
  read: SourceReader,
): string | null {
  const declared = declarationLines(read(link.path), link.name);
  if (link.lines === null) {
    if (declared.length > 0) return null;
  } else {
    const [first, last] = link.lines;
    if (declared.some((line) => first <= line && line <= last)) return null;
    if (declared.length > 0) {
      return `\`${link.name}\` is declared in ${link.path} on line ${declared.join(", ")}, outside #L${first}-L${last}`;
    }
  }
  const elsewhere = declaringFiles(repo, link.name, read, link.path);
  const where =
    elsewhere.length === 1
      ? `${elsewhere[0]} declares it; \`--fix\` relinks it`
      : elsewhere.length === 0
        ? "no tracked source declares it"
        : `${elsewhere.length} tracked sources declare it`;
  return `\`${link.name}\` is not declared at the top level of ${link.path}; ${where}`;
}

export function symbolLinkIssues(
  repo: RepositoryFiles,
  document: string,
  source: string,
  read: SourceReader,
): DocLinkIssue[] {
  return findSymbolLinks(repo, document, source).flatMap((link) => {
    const reason = symbolLinkProblem(repo, link, read);
    return reason === null
      ? []
      : [
          {
            file: document,
            line: link.line,
            column: link.start + 1,
            target: link.target,
            reason,
          },
        ];
  });
}

/**
 * `source` with each symbol link whose target no longer declares the name
 * relinked to the one tracked source that does. A name declared outside the
 * linked lines, or by several sources, is left for a person to resolve.
 */
export function relinkSymbols(
  repo: RepositoryFiles,
  document: string,
  source: string,
  read: SourceReader,
): string {
  const lines = source.split("\n");
  const moves = findSymbolLinks(repo, document, source)
    .flatMap((link) => {
      if (declarationLines(read(link.path), link.name).length > 0) return [];
      const files = declaringFiles(repo, link.name, read, link.path);
      return files.length === 1 && files[0] !== undefined
        ? [{ link, path: files[0] }]
        : [];
    })
    .sort(
      (left, right) =>
        right.link.line - left.link.line || right.link.start - left.link.start,
    );
  for (const { link, path } of moves) {
    const index = link.line - 1;
    const text = lines[index] ?? "";
    const target = /^https?:/i.test(link.target)
      ? `https://github.com/${repositorySlug}/blob/main/${path}`
      : posix.relative(posix.dirname(document), path);
    const destination = text[link.start] === "<" ? `<${target}>` : target;
    lines[index] =
      `${text.slice(0, link.start)}${destination}${text.slice(link.end)}`;
  }
  return lines.join("\n");
}
