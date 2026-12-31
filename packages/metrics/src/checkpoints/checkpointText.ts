/**
 * Turns the free-form text recorded on a checkpoint into readable HTML:
 * manifest notes become paragraphs and clause lists with code spans, issue
 * links, and arrows, and captured client SQL becomes its table plus an
 * unquoted statement.
 */

import { escapeHtml, GITHUB_REPO_URL } from "../web";

const SENTENCE_BREAK = /(?<=[.!?])\s+(?=[A-Z(`#])/u;
const CODE_SPAN = /`([^`]+)`/u;
const ISSUE_REF = /(^|[^\w/])#(\d+)\b/gu;
const ARROW = /\s*->\s*/gu;
const MIN_LIST_CLAUSES = 3;

function issueLink(num: string): string {
  return `<a href="${GITHUB_REPO_URL}/issues/${num}">#${num}</a>`;
}

function renderInline(text: string): string {
  return text
    .split(CODE_SPAN)
    .map((part, index) => {
      if (index % 2 === 1) {
        const ref = /^#(\d+)$/u.exec(part)?.[1];
        return ref ? issueLink(ref) : `<code>${escapeHtml(part)}</code>`;
      }
      return escapeHtml(part.replace(ARROW, " → ")).replace(
        ISSUE_REF,
        (_, lead: string, num: string) => lead + issueLink(num),
      );
    })
    .join("");
}

/** Splits on `separator` only outside parentheses and code spans. */
function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inCode = false;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === "`") inCode = !inCode;
    else if (!inCode && char === "(") depth++;
    else if (!inCode && char === ")") depth = Math.max(0, depth - 1);
    else if (!inCode && depth === 0 && text.startsWith(separator, index)) {
      parts.push(text.slice(start, index));
      start = index + separator.length;
      index = start - 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

function renderSentence(sentence: string): string {
  const clauses = splitTopLevel(sentence, "; ");
  if (clauses.length < MIN_LIST_CLAUSES) {
    return `<p>${renderInline(sentence)}</p>`;
  }
  const [first = "", ...rest] = clauses;
  const [lead, firstItem] = splitTopLevel(first, ": ");
  const items = firstItem === undefined ? clauses : [firstItem, ...rest];
  const leadHtml =
    firstItem === undefined || lead === undefined
      ? ""
      : `<p>${renderInline(`${lead}:`)}</p>`;
  const listHtml = items
    .map((item) => `<li>${renderInline(item)}</li>`)
    .join("");
  return `${leadHtml}<ul>${listHtml}</ul>`;
}

/** Renders checkpoint notes as escaped paragraphs and clause lists. */
export function renderNotesHtml(notes: string): string {
  return notes.trim().split(SENTENCE_BREAK).map(renderSentence).join("");
}

const TABLE_REF = /\b(?:from|into|update)\s+"([^"]+)"/iu;
const QUALIFIED_COLUMN = /"([^"]+)"\."/u;
const QUOTED_IDENTIFIER = /"([A-Za-z_][A-Za-z0-9_]*)(?:"|(?=…$))/gu;

/** Names a captured SQL statement by its table and drops identifier quoting. */
export function summarizeSql(sql: string): {
  readonly table: string | undefined;
  readonly text: string;
} {
  const table = TABLE_REF.exec(sql)?.[1] ?? QUALIFIED_COLUMN.exec(sql)?.[1];
  const unqualified = table ? sql.replaceAll(`"${table}".`, "") : sql;
  return { table, text: unqualified.replace(QUOTED_IDENTIFIER, "$1") };
}
