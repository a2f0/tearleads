/**
 * Generates the inline progressive-enhancement script for the metrics page.
 * Every decision function in `src/pageLogic.ts` is embedded by source so the
 * browser executes the exact pure functions covered by unit tests.
 */

import * as pageLogic from "./pageLogic";
import * as reviewsExplorer from "./reviewsExplorer";
import * as reviewsExplorerState from "./reviewsExplorerState";

function embeddedPureFunctions(): string {
  return [pageLogic, reviewsExplorer, reviewsExplorerState]
    .flatMap((module) => Object.values(module))
    .filter((value) => typeof value === "function")
    .map((fn) => fn.toString())
    .join("\n");
}

function tooltipWiring(): string {
  return `
  const tip = document.getElementById("tooltip");
  const itemOf = el => (el instanceof Element ? el.closest(".hm-cell, .lb-bar, .pt, .bar-row") : null);
  let tipState = { status: "hidden" };
  let syncedCp = null;

  const setSyncedCp = cpKey => {
    if (syncedCp === cpKey) return;
    for (const el of document.querySelectorAll(".is-sync")) el.classList.remove("is-sync");
    syncedCp = cpKey;
    if (!cpKey) return;
    const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(cpKey) : cpKey;
    for (const el of document.querySelectorAll('[data-cp="' + escaped + '"]')) el.classList.add("is-sync");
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
      // A largest-days bar shows its tooltip above its fill rather than above its full-height column.
      const anchor = tipState.target.querySelector(".lb-fill") || tipState.target;
      const at = placeTooltip(anchor.getBoundingClientRect(), tip.getBoundingClientRect(), document.documentElement.clientWidth);
      tip.style.transform = "translate(" + (at.left + scrollX) + "px, " + (at.top + scrollY) + "px)";
    }
    setSyncedCp(tipState.target.getAttribute("data-cp"));
  };

  const dispatchTip = event => {
    tipState = nextTooltip(tipState, event);
    renderTip();
  };

  // One cell per heatmap or largest-days chart is the Tab stop: the last one focused.
  const roveCell = cell => {
    const table = cell.closest("table");
    if (!table) return;
    for (const other of table.querySelectorAll('.hm-cell[tabindex="0"], .lb-bar[tabindex="0"]')) other.tabIndex = -1;
    cell.tabIndex = 0;
  };

  const ensureHeatmapTabStops = () => {
    for (const table of document.querySelectorAll(".heatmap")) {
      const active = table.querySelector('.hm-cell[tabindex="0"]');
      if (active && !active.closest("tr")?.hidden) continue;
      if (active) active.tabIndex = -1;
      const visibleRow = [...table.tBodies[0].rows].find(row => !row.hidden);
      const fallback = visibleRow ? visibleRow.querySelector(".hm-cell:last-child") : null;
      if (fallback) fallback.tabIndex = 0;
    }
  };

  const roveSvgPoint = pt => {
    const svg = pt.closest("svg");
    if (!svg) return;
    for (const other of svg.querySelectorAll('.pt[tabindex="0"]')) other.setAttribute("tabindex", "-1");
    pt.setAttribute("tabindex", "0");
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
    if (item.matches(".hm-cell, .lb-bar")) roveCell(item);
    else if (item.classList.contains("pt")) roveSvgPoint(item);
    dispatchTip({ type: "focus", target: item });
  });
  document.addEventListener("focusout", event => {
    if (itemOf(event.target)) dispatchTip({ type: "blur" });
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape") return dispatchTip({ type: "dismiss" });
    const pt = event.target instanceof Element ? event.target.closest(".pt") : null;
    if (pt) {
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        const pts = [...pt.closest("svg").querySelectorAll(".pt")];
        const idx = pts.indexOf(pt);
        const next = pts[idx + (event.key === "ArrowRight" ? 1 : -1)];
        if (next) { roveSvgPoint(next); next.focus(); }
      } else if ((event.key === "Enter" || event.key === " ") && pt.hasAttribute("data-cp")) {
        event.preventDefault();
        activateCheckpoint(pt.getAttribute("data-cp"));
      }
      return;
    }
    const cell = event.target instanceof Element ? event.target.closest(".hm-cell, .lb-bar") : null;
    if (!cell) return;
    const to = stepGrid(event.key, cell.parentElement.rowIndex, cell.cellIndex);
    if (!to) return;
    event.preventDefault();
    const table = cell.closest("table");
    let rowIdx = to[0];
    const colIdx = to[1];
    const rowStep = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    while (rowStep !== 0 && table.rows[rowIdx] && table.rows[rowIdx].hidden) rowIdx += rowStep;
    const next = table.rows[rowIdx]?.cells[colIdx];
    if (!next || !next.matches(".hm-cell, .lb-bar") || next.closest("tr")?.hidden) return;
    roveCell(next);
    next.focus();
  });
  addEventListener("scroll", renderTip, true);
  addEventListener("resize", renderTip);`;
}

function inspectorAndDimensionWiring(): string {
  return `
  const inspector = document.getElementById("cp-inspector");
  const inspectorPanes = inspector ? [...inspector.querySelectorAll("[data-insp-cp]")] : [];
  const checkpointKeys = inspectorPanes.map(pane => pane.dataset.inspCp);
  let pickedCheckpoint = null;

  const selectCheckpoint = cpKey => {
    if (!inspector || !checkpointKeys.includes(cpKey)) return;
    pickedCheckpoint = cpKey;
    inspector.dataset.activeCp = cpKey;
    for (const pane of inspectorPanes) pane.hidden = pane.dataset.inspCp !== cpKey;
    for (const chip of document.querySelectorAll(".cp-chip")) chip.classList.toggle("is-active", chip.dataset.selectCp === cpKey);
  };

  const activateCheckpoint = cpKey => {
    if (!checkpointKeys.includes(cpKey)) return;
    selectCheckpoint(cpKey);
    history.replaceState(null, "", "#" + cpKey);
  };

  document.addEventListener("click", event => {
    const target = event.target instanceof Element ? event.target.closest("[data-select-cp], .hm-cell[data-cp], .pt[data-cp]") : null;
    if (!target) return;
    activateCheckpoint(target.getAttribute("data-select-cp") || target.getAttribute("data-cp"));
  });

  const dimPanel = document.getElementById("dim-filters");
  if (dimPanel) {
    const boxes = [...dimPanel.querySelectorAll('input[name="dim"]')];
    const applyDims = () => {
      const chosen = new Set(boxes.filter(b => b.checked).map(b => b.value));
      for (const el of document.querySelectorAll("[data-dim]")) el.hidden = !chosen.has(el.dataset.dim);
      ensureHeatmapTabStops();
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
    const dates = cbData.days.map(day => day.date);
    const largest = document.getElementById("cb-largest-chart");
    const padX = 10, padTop = 18, padBottom = 26, innerH = 210 - padTop - padBottom;
    const updateSvg = (svgId, primary, secondary, unit) => {
      const svg = document.getElementById(svgId);
      if (!svg) return;
      const maxVal = Math.max(1, ...primary, ...(secondary || [])) * 1.06;
      const pLine = svg.querySelector(".cb-line-primary");
      const pArea = svg.querySelector(".cb-area-primary");
      const sLine = svg.querySelector(".cb-line-secondary");
      if (pLine) pLine.setAttribute("d", buildSvgLinePath(primary, 760, 210, padX, padTop, padBottom, 0, maxVal));
      if (pArea) pArea.setAttribute("d", buildSvgAreaPath(primary, 760, 210, padX, padTop, padBottom, 0, maxVal));
      if (sLine && secondary) sLine.setAttribute("d", buildSvgLinePath(secondary, 760, 210, padX, padTop, padBottom, 0, maxVal));
      const maxLbl = svg.querySelector(".cb-max-label");
      const midLbl = svg.querySelector(".cb-mid-label");
      if (maxLbl) maxLbl.textContent = Math.round(maxVal).toLocaleString("en-US") + " " + unit;
      if (midLbl) midLbl.textContent = Math.round(maxVal / 2).toLocaleString("en-US") + " " + unit;
      const pLabel = svg.dataset.primaryLabel || "Value";
      const sLabel = svg.dataset.secondaryLabel || "";
      for (const dot of svg.querySelectorAll(".cb-pt")) {
        const idx = Number(dot.dataset.dayIndex);
        const val = primary[idx] || 0;
        const y = padTop + innerH - (val / maxVal) * innerH;
        dot.setAttribute("cy", y.toFixed(1));
        const date = cbData.days[idx]?.date || "";
        const sVal = secondary ? secondary[idx] : undefined;
        const sTxt = sVal !== undefined && sLabel ? ", " + sLabel + ": " + sVal.toLocaleString("en-US") + " " + unit : "";
        dot.setAttribute("aria-label", formatShortIsoDate(date) + " — " + pLabel + ": " + val.toLocaleString("en-US") + " " + unit + sTxt);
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
      if (largest) {
        const chart = largestDaysChart(dates, series.sourceCode, series.testCode, Number(largest.dataset.columns), Number(largest.dataset.height));
        largest.tBodies[0].innerHTML = chart.row;
        largest.setAttribute("aria-label", chart.heading);
        document.getElementById("cb-largest-heading").textContent = chart.heading;
        document.getElementById("cb-largest-peak").textContent = chart.peak;
        // The redraw replaced every bar, so a tooltip on one, or on a focused one it would return to, goes with it.
        const gone = item => item !== null && !item.isConnected;
        if (tipState.status !== "hidden" && (gone(tipState.target) || gone(focusedTarget(tipState)))) dispatchTip({ type: "dismiss" });
      }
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

  const openHash = () => {
    const route = resolveHashRoute(location.hash, checkpointKeys);
    if (!route) return;
    if (route.section !== "epochs") {
      for (const id of routeRadioIds(route.section)) {
        const radio = document.getElementById(id);
        if (radio) radio.checked = true;
      }
      return;
    }
    const epochsTab = document.getElementById("tab-epochs");
    if (epochsTab) epochsTab.checked = true;
    if (route.checkpointKey) selectCheckpoint(route.checkpointKey);
  };
  for (const radio of document.querySelectorAll(".tab-radio, .scope-radio")) {
    radio.addEventListener("change", () => {
      dispatchTip({ type: "dismiss" });
      if (!radio.classList.contains("tab-radio") && !radio.classList.contains("view-radio")) return;
      // Returning to the Codebase tab keeps its Code Health view in the hash.
      const viewHealth = document.getElementById("view-health");
      const hashId = radio.id === "tab-codebase" && viewHealth && viewHealth.checked ? "view-health" : radio.id;
      const hash = tabHashFor(hashId, pickedCheckpoint);
      if (hash) history.replaceState(null, "", hash);
    });
  }
  addEventListener("hashchange", openHash);
  openHash();`;
}

/** Agent Reviews run explorer: selects drive `nextReviewsExplorer`, and each state redraws the output. */
function reviewsExplorerWiring(): string {
  return `
  const rvPanel = document.getElementById("reviews-filters");
  if (rvPanel) {
    const rvData = JSON.parse(document.getElementById("reviews-data").textContent);
    const rvOutput = document.getElementById("reviews-explorer-output");
    const rvSelects = [...rvPanel.querySelectorAll("select[data-rv-filter]")];
    const rvCount = filters => filterReviewRunRows(rvData.runRows, filters).length;
    let rvState = { status: "static" };
    const renderReviewsExplorer = () => {
      rvOutput.dataset.status = rvState.status;
      if (rvState.status === "static") return;
      for (const sel of rvSelects) sel.value = rvState.filters[sel.dataset.rvFilter];
      rvOutput.innerHTML = reviewsExplorerHtml(rvData.runRows, rvData.repositories, rvState.filters);
    };
    const dispatchReviewsExplorer = event => {
      rvState = nextReviewsExplorer(rvState, event, rvCount);
      renderReviewsExplorer();
    };
    rvPanel.addEventListener("change", event => {
      const sel = event.target instanceof Element ? event.target.closest("select[data-rv-filter]") : null;
      if (sel) dispatchReviewsExplorer({ type: "select", field: sel.dataset.rvFilter, value: sel.value });
    });
    rvPanel.querySelector("[data-rv-reset]").addEventListener("click", () => dispatchReviewsExplorer({ type: "reset" }));
    dispatchReviewsExplorer({ type: "enable" });
    rvPanel.hidden = false;
  }`;
}

export function buildClientScript(): string {
  return `(() => {\n${embeddedPureFunctions()}\n${tooltipWiring()}\n${inspectorAndDimensionWiring()}\n${codebaseFilterAndHashWiring()}\n${reviewsExplorerWiring()}\n})();`;
}
