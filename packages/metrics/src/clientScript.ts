/**
 * Generates the inline progressive-enhancement script for the metrics page.
 * Every decision function in `src/pageLogic.ts` is embedded by source so the
 * browser executes the exact pure functions covered by unit tests.
 */

import * as pageLogic from "./pageLogic";
import { GITHUB_REPO_URL } from "./web";

function embeddedPureFunctions(): string {
  return Object.values(pageLogic)
    .filter((value) => typeof value === "function")
    .map((fn) => fn.toString())
    .join("\n");
}

function tooltipWiring(): string {
  return `
  const tip = document.getElementById("tooltip");
  const itemOf = el => (el instanceof Element ? el.closest(".hm-cell, .pt, .bar-row") : null);
  let tipState = { status: "hidden" };
  let syncedCp = null;

  const setSyncedCp = cpKey => {
    if (syncedCp === cpKey) return;
    for (const el of document.querySelectorAll(".is-sync")) el.classList.remove("is-sync");
    syncedCp = cpKey;
    if (!cpKey) return;
    for (const el of document.querySelectorAll('[data-cp="' + cpKey + '"]')) el.classList.add("is-sync");
  };

  const renderTip = () => {
    if (tipState.status === "hidden" || !tipState.target.isConnected) {
      tip.hidden = true;
      setSyncedCp(null);
      return;
    }
    const scrollBox = tipState.target.closest(".scroll-box");
    if (scrollBox && !insideHorizontal(tipState.target.getBoundingClientRect(), scrollBox.getBoundingClientRect())) {
      tip.hidden = true;
      return;
    }
    tip.textContent = tipState.target.getAttribute("aria-label") || "";
    tip.hidden = !tip.textContent;
    if (!tip.hidden) {
      const at = placeTooltip(tipState.target.getBoundingClientRect(), tip.getBoundingClientRect(), document.documentElement.clientWidth);
      tip.style.transform = "translate(" + (at.left + scrollX) + "px, " + (at.top + scrollY) + "px)";
    }
    setSyncedCp(tipState.target.getAttribute("data-cp"));
  };

  const dispatchTip = event => {
    tipState = nextTooltip(tipState, event);
    renderTip();
  };

  const roveHeatmap = cell => {
    const table = cell.closest("table");
    if (!table) return;
    for (const other of table.querySelectorAll('.hm-cell[tabindex="0"]')) other.tabIndex = -1;
    cell.tabIndex = 0;
  };

  document.addEventListener("pointerover", event => {
    const item = itemOf(event.target);
    if (item) dispatchTip({ type: "enter", target: item });
  });
  document.addEventListener("pointerout", event => {
    if (itemOf(event.target) && !itemOf(event.relatedTarget)) dispatchTip({ type: "leave" });
  });
  document.addEventListener("focusin", event => {
    const item = itemOf(event.target);
    if (!item) return;
    if (item.classList.contains("hm-cell")) roveHeatmap(item);
    dispatchTip({ type: "focus", target: item });
  });
  document.addEventListener("focusout", event => {
    if (itemOf(event.target)) dispatchTip({ type: "blur" });
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape") return dispatchTip({ type: "dismiss" });
    const cell = event.target instanceof Element ? event.target.closest(".hm-cell") : null;
    if (!cell) return;
    const to = stepGrid(event.key, cell.parentElement.rowIndex, cell.cellIndex);
    if (!to) return;
    event.preventDefault();
    const next = cell.closest("table").rows[to[0]]?.cells[to[1]];
    if (!next || !next.classList.contains("hm-cell")) return;
    roveHeatmap(next);
    next.focus();
  });
  addEventListener("scroll", renderTip, true);
  addEventListener("resize", renderTip);`;
}

function inspectorAndDimensionWiring(): string {
  return `
  const checkpoints = JSON.parse(document.getElementById("epochs-data").textContent);
  const esc = s => String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  const renderBars = (title, items) => {
    if (!items.length) return '<div class="hotspot-col"><h4>' + esc(title) + '</h4><p class="muted">No breakdown recorded on this checkpoint.</p></div>';
    const maxV = Math.max(1, ...items.map(i => i.value));
    return '<div class="hotspot-col"><h4>' + esc(title) + '</h4>' + items.map(i => {
      const pct = Math.max(2, Math.round((i.value / maxV) * 100));
      return '<div class="bar-row" tabindex="0" aria-label="' + esc(i.label + ": " + i.detail) + '"><div class="bar-meta"><code class="bar-name">' + esc(i.label) + '</code><span class="bar-num">' + esc(i.detail) + '</span></div><div class="bar-track"><span class="bar-fill" style="width:' + pct + '%"></span></div></div>';
    }).join("") + "</div>";
  };

  const selectCheckpoint = cpKey => {
    const cp = checkpoints[cpKey];
    if (!cp) return;
    const insp = document.getElementById("cp-inspector");
    if (!insp) return;
    insp.dataset.activeCp = cpKey;
    document.getElementById("insp-id").textContent = cp.shortName;
    document.getElementById("insp-label").textContent = cp.label;
    const prHtml = cp.pr ? '<a href="${GITHUB_REPO_URL}/pull/' + cp.pr + '">PR #' + cp.pr + "</a>" : '<span class="muted">unlinked PR</span>';
    const revHtml = '<a href="${GITHUB_REPO_URL}/commit/' + esc(cp.revision) + '"><code>' + esc(cp.revision.slice(0, 9)) + "</code></a>";
    const issuesHtml = cp.issues.length ? " · " + cp.issues.map(n => '<a href="${GITHUB_REPO_URL}/issues/' + n + '">#' + n + "</a>").join(", ") : "";
    document.getElementById("insp-meta").innerHTML = prHtml + " · " + revHtml + " · <span>" + esc(cp.recordedAt) + "</span>" + issuesHtml;
    document.getElementById("insp-notes").textContent = cp.notes;
    const apiItems = cp.topApiRoutes.map(r => ({ label: r.route, value: r.statements, detail: r.statements.toLocaleString("en-US") + " stmts · " + r.requests.toLocaleString("en-US") + " reqs" }));
    const sqlItems = cp.topClientQueries.map(q => ({ label: q.sql.length > 74 ? q.sql.slice(0, 73) + "…" : q.sql, value: q.count, detail: q.count.toLocaleString("en-US") + " runs · " + q.durationMs.toFixed(1) + " ms" }));
    document.getElementById("insp-hotspots").innerHTML = renderBars("Top API routes (SQL statements)", apiItems) + renderBars("Top client SQLite queries", sqlItems);
    for (const chip of document.querySelectorAll(".cp-chip")) chip.classList.toggle("is-active", chip.dataset.selectCp === cpKey);
  };

  document.addEventListener("click", event => {
    const target = event.target instanceof Element ? event.target.closest("[data-select-cp], .hm-cell[data-cp], .pt[data-cp]") : null;
    if (!target) return;
    const cpKey = target.getAttribute("data-select-cp") || target.getAttribute("data-cp");
    if (cpKey && checkpoints[cpKey]) {
      selectCheckpoint(cpKey);
      history.replaceState(null, "", "#" + cpKey);
    }
  });

  const dimPanel = document.getElementById("dim-filters");
  if (dimPanel) {
    const boxes = [...dimPanel.querySelectorAll('input[name="dim"]')];
    const applyDims = () => {
      const chosen = new Set(boxes.filter(b => b.checked).map(b => b.value));
      for (const el of document.querySelectorAll("[data-dim]")) el.hidden = !chosen.has(el.dataset.dim);
      document.getElementById("dim-summary").textContent = chosenSummary(boxes.map(b => b.checked), "dimension", "dimensions");
    };
    dimPanel.addEventListener("change", applyDims);
    for (const btn of dimPanel.querySelectorAll("[data-dim-choose]")) {
      btn.addEventListener("click", () => {
        for (const box of boxes) box.checked = btn.dataset.dimChoose === "all";
        applyDims();
      });
    }
    applyDims();
    dimPanel.hidden = false;
  }`;
}

function codebaseFilterAndHashWiring(): string {
  return `
  const modPanel = document.getElementById("mod-filters");
  if (modPanel) {
    const cbData = JSON.parse(document.getElementById("codebase-data").textContent);
    const boxes = [...modPanel.querySelectorAll('input[name="mod"]')];
    const updateSvg = (svgId, primary, secondary, unit) => {
      const svg = document.getElementById(svgId);
      if (!svg) return;
      const maxVal = Math.max(1, ...primary, ...(secondary || [])) * 1.06;
      const pLine = svg.querySelector(".cb-line-primary");
      const pArea = svg.querySelector(".cb-area-primary");
      const sLine = svg.querySelector(".cb-line-secondary");
      if (pLine) pLine.setAttribute("d", buildSvgLinePath(primary, 760, 210, 10, 18, 0, maxVal));
      if (pArea) pArea.setAttribute("d", buildSvgAreaPath(primary, 760, 210, 10, 18, 0, maxVal));
      if (sLine && secondary) sLine.setAttribute("d", buildSvgLinePath(secondary, 760, 210, 10, 18, 0, maxVal));
      const maxLbl = svg.querySelector(".cb-max-label");
      const midLbl = svg.querySelector(".cb-mid-label");
      if (maxLbl) maxLbl.textContent = Math.round(maxVal).toLocaleString("en-US") + " " + unit;
      if (midLbl) midLbl.textContent = Math.round(maxVal / 2).toLocaleString("en-US") + " " + unit;
      const denom = Math.max(1, primary.length - 1);
      for (const dot of svg.querySelectorAll(".cb-pt")) {
        const idx = Number(dot.dataset.dayIndex);
        const val = primary[idx] || 0;
        const y = 18 + 166 - (val / maxVal) * 166;
        dot.setAttribute("cy", y.toFixed(1));
        const date = cbData.days[idx]?.date || "";
        const sVal = secondary ? secondary[idx] : undefined;
        const sTxt = sVal !== undefined ? ", Test: " + sVal.toLocaleString("en-US") + " " + unit : "";
        dot.setAttribute("aria-label", date + " — " + val.toLocaleString("en-US") + " " + unit + sTxt);
      }
    };
    const recountModules = () => {
      const selected = boxes.filter(b => b.checked).map(b => b.value);
      const selectedSet = new Set(selected);
      const series = sumSelectedSeries(cbData.days, selected);
      const last = series.sourceCode.length - 1;
      const lastSrc = series.sourceCode[last] || 0;
      const lastTest = series.testCode[last] || 0;
      const lastRatio = series.testRatioPct[last] || 0;
      document.getElementById("cb-kpi-source").textContent = lastSrc.toLocaleString("en-US");
      document.getElementById("cb-kpi-test").textContent = lastTest.toLocaleString("en-US");
      document.getElementById("cb-kpi-total").textContent = (lastSrc + lastTest).toLocaleString("en-US");
      document.getElementById("cb-kpi-ratio").textContent = lastRatio.toFixed(1) + "%";
      updateSvg("cb-chart-loc", series.sourceCode, series.testCode, "lines");
      updateSvg("cb-chart-ratio", series.testRatioPct, null, "%");
      updateSvg("cb-chart-files", series.sourceFiles, series.testFiles, "files");
      for (const row of document.querySelectorAll("[data-mod-row]")) row.hidden = !selectedSet.has(row.dataset.modRow);
      document.getElementById("mod-summary").textContent = chosenSummary(boxes.map(b => b.checked), "module", "modules");
    };
    modPanel.addEventListener("change", recountModules);
    for (const btn of modPanel.querySelectorAll("[data-mod-choose]")) {
      btn.addEventListener("click", () => {
        for (const box of boxes) box.checked = btn.dataset.modChoose === "all";
        recountModules();
      });
    }
    recountModules();
    modPanel.hidden = false;
  }

  const checkpointKeys = Object.keys(checkpoints);
  const openHash = () => {
    const route = resolveHashRoute(location.hash, checkpointKeys);
    if (!route) return;
    if (route.section === "codebase") {
      document.getElementById("tab-codebase").checked = true;
      return;
    }
    document.getElementById("tab-epochs").checked = true;
    if (route.checkpointKey) selectCheckpoint(route.checkpointKey);
  };
  for (const radio of document.querySelectorAll(".tab-radio, .scope-radio")) {
    radio.addEventListener("change", () => dispatchTip({ type: "dismiss" }));
  }
  addEventListener("hashchange", openHash);
  openHash();`;
}

export function buildClientScript(): string {
  return `(() => {\n${embeddedPureFunctions()}\n${tooltipWiring()}\n${inspectorAndDimensionWiring()}\n${codebaseFilterAndHashWiring()}\n})();`;
}
