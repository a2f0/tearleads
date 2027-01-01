import { expect, test } from "bun:test";
import { kpiCard } from "./kpiCard";

test("a card escapes its texts and keeps the markup it is given", () => {
  expect(
    kpiCard({
      dim: "<dim>",
      label: "<label>",
      value: "<value>",
      sub: "<sub>",
      badge: "<i>badge</i>",
      chart: "<svg></svg>",
      valueId: 'a"b',
    }),
  ).toBe(
    '<article class="kpi-card">' +
      '<div class="kpi-head"><span class="kpi-dim">&lt;dim&gt;</span><i>badge</i></div>' +
      '<div class="kpi-label">&lt;label&gt;</div>' +
      '<div class="kpi-row"><strong class="kpi-val" id="a&quot;b">&lt;value&gt;</strong><svg></svg></div>' +
      '<div class="kpi-sub">&lt;sub&gt;</div>' +
      "</article>",
  );
});

test("a card without badge, chart or id leaves no trace of them", () => {
  expect(kpiCard({ dim: "d", label: "l", value: "1", sub: "s" })).toBe(
    '<article class="kpi-card">' +
      '<div class="kpi-head"><span class="kpi-dim">d</span></div>' +
      '<div class="kpi-label">l</div>' +
      '<div class="kpi-row"><strong class="kpi-val">1</strong></div>' +
      '<div class="kpi-sub">s</div>' +
      "</article>",
  );
});
