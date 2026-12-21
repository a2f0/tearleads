/**
 * Browser-side DOM wiring snippets for the interactive Time-Window/Moving-Average
 * controls (`timeSeriesLogic.ts`) and the Epoch Inspector `Compare A -> B`
 * selector (`checkpointCompareLogic.ts`). Included by `clientScript.ts`.
 */

export function timeSeriesSvgHelperWiring(): string {
  return `
  let tsState = { status: "static" };

  const repositionMilestones = (svg, visibleDates, padX, innerW) => {
    let lastLblX = -1e9;
    for (const marker of svg.querySelectorAll(".ms-marker")) {
      const frac = projectDateFraction(visibleDates, marker.dataset.msDate || "");
      if (frac === null) {
        marker.setAttribute("hidden", "");
        continue;
      }
      marker.removeAttribute("hidden");
      const x = padX + frac * innerW;
      const xStr = x.toFixed(1);
      const line = marker.querySelector(".ms-line");
      if (line) { line.setAttribute("x1", xStr); line.setAttribute("x2", xStr); }
      const pt = marker.querySelector(".ms-pt");
      if (pt) pt.setAttribute("cx", xStr);
      const lbl = marker.querySelector(".svg-ms-tag");
      if (lbl) {
        const show = x - lastLblX >= 54 && x >= padX + 18 && x <= padX + innerW - 32;
        if (show) {
          lbl.removeAttribute("hidden");
          lbl.setAttribute("x", (x + 3).toFixed(1));
          lastLblX = x;
        } else {
          lbl.setAttribute("hidden", "");
        }
      }
    }
  };

  const applyDualSvgSeries = (svgId, dates, primary, secondary, unit, cadence) => {
    const svg = document.getElementById(svgId);
    if (!svg || dates.length === 0) return;
    const width = 760, height = 210, padX = 10, padTop = 18, padBottom = 26;
    const innerW = width - padX * 2, innerH = height - padTop - padBottom;
    const activeWindow = tsState.status === "active" ? tsState.window : "all";
    const activeMa = tsState.status === "active" ? tsState.ma : "off";
    const range = filterDatesByWindow(dates, activeWindow);
    const visDates = sliceSeries(dates, range.startIndex, range.endIndex);
    const visPrimary = sliceSeries(primary, range.startIndex, range.endIndex);
    const visSecondary = secondary ? sliceSeries(secondary, range.startIndex, range.endIndex) : null;
    const maDays = movingAverageWindowDays(activeMa);
    // On weekly charts, a 7-day calendar window only covers the current bucket, so skip it.
    const effectiveMaDays = cadence === "weekly" && maDays === 7 ? 0 : maDays;
    const maFull = effectiveMaDays > 0 ? computeMovingAverage(primary, effectiveMaDays, dates) : null;
    const visMa = maFull ? sliceSeries(maFull, range.startIndex, range.endIndex) : null;

    const maxVal = Math.max(1, ...visPrimary, ...(visSecondary || []), ...(visMa || [])) * 1.06;
    const pLine = svg.querySelector(".cb-line-primary");
    const pArea = svg.querySelector(".cb-area-primary");
    const sLine = svg.querySelector(".cb-line-secondary");
    const mLine = svg.querySelector(".cb-line-ma");
    if (pLine) pLine.setAttribute("d", buildSvgLinePath(visPrimary, width, height, padX, padTop, padBottom, 0, maxVal));
    if (pArea) pArea.setAttribute("d", buildSvgAreaPath(visPrimary, width, height, padX, padTop, padBottom, 0, maxVal));
    if (sLine && visSecondary) sLine.setAttribute("d", buildSvgLinePath(visSecondary, width, height, padX, padTop, padBottom, 0, maxVal));
    if (mLine) {
      if (visMa && visMa.length > 0) {
        mLine.setAttribute("d", buildSvgLinePath(visMa, width, height, padX, padTop, padBottom, 0, maxVal));
        mLine.removeAttribute("hidden");
      } else {
        mLine.setAttribute("d", "");
        mLine.setAttribute("hidden", "");
      }
    }

    const maxLbl = svg.querySelector(".cb-max-label");
    const midLbl = svg.querySelector(".cb-mid-label");
    if (maxLbl) maxLbl.textContent = Math.round(maxVal).toLocaleString("en-US") + " " + unit;
    if (midLbl) midLbl.textContent = Math.round(maxVal / 2).toLocaleString("en-US") + " " + unit;
    const firstLbl = svg.querySelector(".cb-date-first");
    const midDateLbl = svg.querySelector(".cb-date-mid");
    const lastLbl = svg.querySelector(".cb-date-last");
    if (firstLbl) firstLbl.textContent = formatShortIsoDate(visDates[0] || "");
    if (midDateLbl) midDateLbl.textContent = formatShortIsoDate(visDates[Math.floor(visDates.length / 2)] || "");
    if (lastLbl) lastLbl.textContent = formatShortIsoDate(visDates[visDates.length - 1] || "");

    const pLabel = svg.dataset.primaryLabel || "Value";
    const sLabel = svg.dataset.secondaryLabel || "";
    const denom = Math.max(1, visDates.length - 1);
    const ptsGroup = svg.querySelector(".cb-points");
    if (ptsGroup) {
      const sampleStep = Math.max(1, Math.floor(visDates.length / 28));
      const hitIndices = [];
      for (let i = 0; i < visDates.length; i += sampleStep) hitIndices.push(i);
      if (hitIndices[hitIndices.length - 1] !== visDates.length - 1) hitIndices.push(visDates.length - 1);
      ptsGroup.innerHTML = hitIndices.map((idx, pos) => {
        const d = visDates[idx] || "";
        const pv = visPrimary[idx] || 0;
        const sv = visSecondary ? visSecondary[idx] : undefined;
        const mv = visMa ? visMa[idx] : undefined;
        const x = padX + (idx / denom) * innerW;
        const y = padTop + innerH - (pv / maxVal) * innerH;
        const sTxt = sv !== undefined && sLabel ? ", " + sLabel + ": " + sv.toLocaleString("en-US") + " " + unit : "";
        const mTxt = mv !== undefined ? ", " + activeMa + " MA: " + mv.toLocaleString("en-US") + " " + unit : "";
        const tip = formatShortIsoDate(d) + " — " + pLabel + ": " + pv.toLocaleString("en-US") + " " + unit + sTxt + mTxt;
        return '<circle class="pt cb-pt" cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="3.4" fill="var(--accent)" stroke="var(--surface)" stroke-width="1.5" tabindex="' + (pos === hitIndices.length - 1 ? "0" : "-1") + '" data-day-index="' + idx + '" data-date="' + escapeCompareHtml(d) + '" aria-label="' + escapeCompareHtml(tip) + '" />';
      }).join("");
    }
    repositionMilestones(svg, visDates, padX, innerW);
  };`;
}

export function timeSeriesControlsWiring(): string {
  return `
  const tsBar = document.getElementById("ts-controls");
  const tsDataEl = document.getElementById("ts-charts-data");
  const tsCharts = tsDataEl ? JSON.parse(tsDataEl.textContent) : {};
  let onTsChanged = () => {};

  const renderTsCharts = () => {
    if (tsBar && tsState.status === "active") {
      tsBar.dataset.tsStatus = tsState.status;
      for (const btn of tsBar.querySelectorAll("[data-ts-window]")) {
        btn.setAttribute("aria-pressed", String(btn.dataset.tsWindow === tsState.window));
      }
      for (const btn of tsBar.querySelectorAll("[data-ts-ma]")) {
        btn.setAttribute("aria-pressed", String(btn.dataset.tsMa === tsState.ma));
      }
      const statusEl = document.getElementById("ts-status-summary");
      if (statusEl) {
        const winText = tsState.window === "all" ? "All history" : "Last " + tsState.window;
        const maText = tsState.ma === "off" ? "raw series" : tsState.ma + " moving average overlay";
        statusEl.textContent = winText + " · " + maText;
      }
    }
    for (const [svgId, series] of Object.entries(tsCharts)) {
      applyDualSvgSeries(svgId, series.dates, series.primary, series.secondary || null, series.unit, series.cadence || "daily");
    }
    onTsChanged();
  };

  if (tsBar) {
    const dispatchTs = event => {
      tsState = transitionTimeSeriesControl(tsState, event);
      renderTsCharts();
    };
    tsBar.addEventListener("click", event => {
      const winBtn = event.target instanceof Element ? event.target.closest("[data-ts-window]") : null;
      if (winBtn) return dispatchTs({ type: "setWindow", window: winBtn.dataset.tsWindow });
      const maBtn = event.target instanceof Element ? event.target.closest("[data-ts-ma]") : null;
      if (maBtn) return dispatchTs({ type: "setMa", ma: maBtn.dataset.tsMa });
      const resetBtn = event.target instanceof Element ? event.target.closest("[data-ts-reset]") : null;
      if (resetBtn) return dispatchTs({ type: "reset" });
    });
    dispatchTs({ type: "enable" });
    tsBar.hidden = false;
  }`;
}

export function checkpointCompareWiring(): string {
  return `
  const cmpBar = document.getElementById("cp-compare-controls");
  const cmpDataEl = document.getElementById("cp-compare-data");
  const cmpOut = document.getElementById("cp-compare-output");
  const cmpSelectA = document.getElementById("cp-compare-a");
  const cmpSelectB = document.getElementById("cp-compare-b");

  if (cmpBar && cmpDataEl && cmpOut && cmpSelectA && cmpSelectB) {
    const cmpData = JSON.parse(cmpDataEl.textContent);
    const cpByKey = new Map(cmpData.checkpoints.map(cp => [cp.key, cp]));
    const cpOrder = cmpData.checkpoints.map(cp => cp.key);
    let cmpState = { status: "static" };

    const defaultBaselineOf = targetKey => {
      const idx = cpOrder.indexOf(targetKey);
      return idx > 0 ? cpOrder[idx - 1] : null;
    };

    const renderCompare = () => {
      cmpOut.dataset.compareStatus = cmpState.status;
      if (cmpState.status === "static") return;
      const baseKey = cmpState.status === "comparing" ? cmpState.baselineKey : cmpState.checkpointKey;
      const targetKey = cmpState.status === "comparing" ? cmpState.targetKey : cmpState.checkpointKey;
      cmpSelectA.value = baseKey;
      cmpSelectB.value = targetKey;
      const baseCp = cpByKey.get(baseKey);
      const targetCp = cpByKey.get(targetKey);
      if (baseCp && targetCp) {
        cmpOut.innerHTML = renderCheckpointCompareHtml(cmpData.specs, cmpData.wireSpecs, baseCp, targetCp);
        cmpOut.hidden = false;
      }
    };

    const dispatchCompare = event => {
      cmpState = transitionCheckpointCompare(cmpState, event, cpOrder);
      renderCompare();
    };

    syncCompareToSelected = cpKey => {
      dispatchCompare({ type: "selectTarget", targetKey: cpKey, defaultBaselineKey: defaultBaselineOf(cpKey) });
    };

    cmpSelectA.addEventListener("change", () => dispatchCompare({ type: "setBaseline", key: cmpSelectA.value }));
    cmpSelectB.addEventListener("change", () => {
      dispatchCompare({ type: "setTarget", key: cmpSelectB.value });
      selectCheckpoint(cmpSelectB.value, true);
    });
    const swapBtn = document.getElementById("cp-compare-swap");
    if (swapBtn) {
      swapBtn.addEventListener("click", () => {
        dispatchCompare({ type: "swap" });
        if (cmpState.status === "comparing") selectCheckpoint(cmpState.targetKey, true);
      });
    }
    const prevBtn = document.getElementById("cp-compare-prev");
    if (prevBtn) {
      prevBtn.addEventListener("click", () => {
        const active = cmpState.status === "comparing" ? cmpState.targetKey : cmpState.status === "same" ? cmpState.checkpointKey : cpOrder[cpOrder.length - 1];
        if (active) syncCompareToSelected(active);
      });
    }

    const latestKey = cpOrder[cpOrder.length - 1];
    if (latestKey) {
      const prevKey = defaultBaselineOf(latestKey) || latestKey;
      dispatchCompare({ type: "enable", baselineKey: prevKey, targetKey: latestKey });
      cmpBar.hidden = false;
    }
  }`;
}
