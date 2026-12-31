import { describe, expect, test } from "bun:test";
import { renderNotesHtml, summarizeSql } from "./checkpointText";

const ISSUE_URL = "https://github.com/a2f0/tearleads/issues";

describe("renderNotesHtml", () => {
  test("renders code spans, issue links, and arrows inside escaped paragraphs", () => {
    expect(
      renderNotesHtml(
        "Sweep on `cc08b6a3d` after `#3534` and #3500: 179 -> 20.5 <reqs>. Next sentence.",
      ),
    ).toBe(
      `<p>Sweep on <code>cc08b6a3d</code> after <a href="${ISSUE_URL}/3534">#3534</a> and <a href="${ISSUE_URL}/3500">#3500</a>: 179 → 20.5 &lt;reqs&gt;.</p><p>Next sentence.</p>`,
    );
  });

  test("keeps decimals, ranges, and lowercase continuations in one sentence", () => {
    expect(renderNotesHtml("E4-D1.1..D1.5 ran 3.08x faster. then more.")).toBe(
      "<p>E4-D1.1..D1.5 ran 3.08x faster. then more.</p>",
    );
  });

  test("lists three or more top-level clauses under their lead", () => {
    expect(
      renderNotesHtml(
        "Tradeoffs: +3 ceilings (15 -> 18; ratcheted); +2 tables; +1 scan.",
      ),
    ).toBe(
      "<p>Tradeoffs:</p><ul><li>+3 ceilings (15 → 18; ratcheted)</li><li>+2 tables</li><li>+1 scan.</li></ul>",
    );
  });

  test("leaves two clauses as a paragraph and lists clauses without a lead", () => {
    expect(renderNotesHtml("one; two")).toBe("<p>one; two</p>");
    expect(renderNotesHtml("one; two; three")).toBe(
      "<ul><li>one</li><li>two</li><li>three</li></ul>",
    );
  });
});

describe("summarizeSql", () => {
  test("names the FROM table and strips its qualifiers and identifier quotes", () => {
    expect(
      summarizeSql(
        'select "version" from "principal_policy_checkpoints" where "principal_policy_checkpoints"."principal_type" = ?',
      ),
    ).toEqual({
      table: "principal_policy_checkpoints",
      text: "select version from principal_policy_checkpoints where principal_type = ?",
    });
  });

  test("falls back to the first column qualifier when FROM was truncated", () => {
    expect(
      summarizeSql('select "documents"."local_id", "documents"."snapshot_end…'),
    ).toEqual({
      table: "documents",
      text: "select local_id, snapshot_end…",
    });
  });

  test("keeps other tables' qualifiers and returns no table for unknown shapes", () => {
    expect(
      summarizeSql('select "a"."id" from "a" join "b" on "b"."a_id" = "a"."id"')
        .text,
    ).toBe("select id from a join b on b.a_id = id");
    expect(summarizeSql("pragma user_version")).toEqual({
      table: undefined,
      text: "pragma user_version",
    });
  });
});
