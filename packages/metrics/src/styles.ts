/**
 * Responsive light/dark CSS aligned with Tearleads' website visual system
 * (packages/website/src/styles/tokens.css), with CSS-only radio switching for
 * top-level sections and epoch scopes.
 */

import type { EpochScope } from "./epochs/epochsView";
import { renderExtraStyles } from "./stylesExtras";
import { DARK, FONT_MONO, FONT_SANS, LIGHT, themeCssVariables } from "./theme";

function scopeRules(scopes: readonly EpochScope[]): string {
  return scopes
    .map((scope) => {
      const id = `#scope-${scope.id}`;
      return [
        `${id}:checked~.shell .scope-${scope.id}{display:block}`,
        `${id}:checked~.shell label[for="scope-${scope.id}"]{background:var(--ink);color:var(--bg);border-color:var(--ink)}`,
        `${id}:checked~.shell label[for="scope-${scope.id}"] small{color:var(--bg);opacity:.78}`,
        `${id}:focus-visible~.shell label[for="scope-${scope.id}"]{outline:2px solid var(--accent);outline-offset:2px}`,
      ].join("");
    })
    .join("\n");
}

export function renderStyles(scopes: readonly EpochScope[]): string {
  return `:root{color-scheme:light dark;${themeCssVariables(LIGHT)}}
@media (prefers-color-scheme:dark){:root{${themeCssVariables(DARK)}}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.55 ${FONT_SANS};-webkit-font-smoothing:antialiased}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
code{font-family:${FONT_MONO};font-size:.9em}
.tab-radio,.scope-radio{position:absolute;opacity:0;pointer-events:none}
.topbar{background:var(--chrome);color:var(--chrome-ink);border-bottom:1px solid var(--line)}
.topbar-inner{max-width:1180px;margin:0 auto;padding:12px 20px;display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:10px;color:var(--chrome-ink);font-weight:650;font-size:15px;letter-spacing:-.01em}
.brand-dot{width:10px;height:10px;border-radius:2px;background:var(--accent);display:inline-block}
.top-links{display:flex;gap:16px;font-size:13px}
.top-links a{color:var(--chrome-ink);opacity:.85}.top-links a:hover{opacity:1;text-decoration:none}
main{max-width:1180px;margin:0 auto;padding:28px 20px 56px}
.hero{margin-bottom:20px}
.hero h1{margin:0;font-size:clamp(1.65rem,1.35rem + 1vw,2.2rem);font-weight:650;letter-spacing:-.02em;line-height:1.15}
.hero p{margin:6px 0 0;color:var(--ink-2);max-width:74ch}
.primary-tabs{display:flex;gap:8px;margin:20px 0 22px;border-bottom:1px solid var(--line);padding-bottom:12px;flex-wrap:wrap}
.primary-tab{padding:8px 14px;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:var(--ink-2);font-weight:600;font-size:13px;cursor:pointer;user-select:none}
.primary-tab:hover{color:var(--ink);background:var(--hover)}
#tab-epochs:checked~.shell .section-epochs{display:block}
#tab-core:checked~.shell .section-core{display:block}
#tab-codebase:checked~.shell .section-codebase{display:block}
#tab-api:checked~.shell .section-api{display:block}
#tab-formal:checked~.shell .section-formal{display:block}
#tab-ci:checked~.shell .section-ci{display:block}
#tab-reviews:checked~.shell .section-reviews{display:block}
#tab-epochs:checked~.shell label[for="tab-epochs"],#tab-core:checked~.shell label[for="tab-core"],#tab-codebase:checked~.shell label[for="tab-codebase"],#tab-api:checked~.shell label[for="tab-api"],#tab-formal:checked~.shell label[for="tab-formal"],#tab-ci:checked~.shell label[for="tab-ci"],#tab-reviews:checked~.shell label[for="tab-reviews"]{background:var(--accent);color:#fff;border-color:var(--accent)}
#tab-epochs:focus-visible~.shell label[for="tab-epochs"],#tab-core:focus-visible~.shell label[for="tab-core"],#tab-codebase:focus-visible~.shell label[for="tab-codebase"],#tab-api:focus-visible~.shell label[for="tab-api"],#tab-formal:focus-visible~.shell label[for="tab-formal"],#tab-ci:focus-visible~.shell label[for="tab-ci"],#tab-reviews:focus-visible~.shell label[for="tab-reviews"]{outline:2px solid var(--ink);outline-offset:2px}
.section-epochs,.section-core,.section-codebase,.section-api,.section-formal,.section-ci,.section-reviews,.scope-pane{display:none}
#view-lines:checked~.shell .view-pane-health,#view-health:checked~.shell .view-pane-lines{display:none}
#view-lines:checked~.shell label[for="view-lines"],#view-health:checked~.shell label[for="view-health"]{background:var(--ink);color:var(--bg);border-color:var(--ink)}
#view-lines:checked~.shell label[for="view-lines"] small,#view-health:checked~.shell label[for="view-health"] small{color:var(--bg);opacity:.78}
#view-lines:focus-visible~.shell label[for="view-lines"],#view-health:focus-visible~.shell label[for="view-health"]{outline:2px solid var(--accent);outline-offset:2px}
${scopeRules(scopes)}
.scope-bar{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px}
.scope-tab{display:flex;flex-direction:column;gap:1px;padding:7px 12px;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:var(--ink);cursor:pointer;font-size:13px;font-weight:600}
.scope-tab small{font-size:11px;font-weight:400;color:var(--ink-3)}
.scope-tab:hover{background:var(--hover)}
.kpi-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px;margin-bottom:16px}
.kpi-card{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:12px 14px;display:flex;flex-direction:column;gap:4px}
.kpi-head{display:flex;justify-content:space-between;align-items:center;gap:8px}
.kpi-dim,.chart-dim{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--ink-3);font-weight:600}
.kpi-label{font-size:13px;color:var(--ink-2)}
.kpi-row{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:2px}
.kpi-val{font-family:${FONT_MONO};font-size:19px;font-weight:650;font-variant-numeric:tabular-nums}
.kpi-sub{font-size:11px;color:var(--ink-3);font-family:${FONT_MONO};font-variant-numeric:tabular-nums}
.sparkline{width:92px;height:26px;flex:none}
.badge{font-family:${FONT_MONO};font-size:11px;font-weight:600;padding:2px 7px;border-radius:999px;font-variant-numeric:tabular-nums;white-space:nowrap}
.badge-good{background:var(--accent-soft);color:var(--accent)}
.badge-bad{background:var(--danger-soft);color:var(--danger)}
.badge-warn{background:color-mix(in srgb,var(--warn) 14%,transparent);color:var(--warn)}
.badge-neutral{background:var(--surface-muted);color:var(--ink-2)}
.np-panel{border-left:3px solid var(--accent)}
.np-head-badges{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.np-alerts{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:14px;align-items:center}
.np-subpanel{margin-top:16px;padding-top:14px;border-top:1px solid var(--line)}
.np-subpanel h4{margin:0 0 6px;font-size:13.5px;font-weight:650}
.np-subpanel h5{margin:0;font-size:12.5px;font-weight:650}
.panel{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:16px;margin-bottom:16px}
.panel-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:12px;flex-wrap:wrap}
.panel-head h3{margin:0;font-size:15px;font-weight:650}
.muted{margin:2px 0 0;color:var(--ink-2);font-size:12.5px}
.scroll-box{overflow-x:auto}
.scroll-box-tall{max-height:560px;overflow-y:auto}
.scroll-box-tall thead th{position:sticky;top:0;background:var(--surface);z-index:1}
.data-table td.api-change-list{white-space:normal}
.api-change{display:flex;gap:6px;font-size:12px;line-height:1.5}
.api-change-sign{font-family:${FONT_MONO};color:var(--ink-3);width:1ch;flex:none}
.heatmap{border-collapse:separate;border-spacing:3px;width:max-content;font-size:12px}
.hm-corner{text-align:left;padding:0 10px 6px 0;color:var(--ink-3);font-weight:600;position:sticky;left:0;background:var(--surface);z-index:2}
.hm-col-head{padding:0 1px 6px;vertical-align:bottom}
.cp-chip{border:1px solid var(--line);border-radius:5px;background:var(--surface-muted);color:var(--ink);font:11px/1.2 ${FONT_MONO};padding:3px 5px;cursor:pointer;white-space:nowrap}
.cp-chip:hover,.cp-chip.is-active{border-color:var(--accent);color:var(--accent)}
.hm-row-label{text-align:left;padding:0 10px 0 0;font-weight:500;white-space:nowrap;position:sticky;left:0;background:var(--surface);z-index:1;color:var(--ink)}
.hm-dim{font-family:${FONT_MONO};font-size:10.5px;color:var(--ink-3);display:inline-block;min-width:80px}
.hm-cell{width:28px;height:16px;border-radius:3px;cursor:pointer;outline:1px solid rgb(0 0 0 / 6%);outline-offset:-1px}
.hm-cell:focus-visible,.hm-cell.is-sync{outline:2px solid var(--ink);outline-offset:-1px}
.hm-good-1{background:var(--good-1)}.hm-good-2{background:var(--good-2)}.hm-good-3{background:var(--good-3)}.hm-good-4{background:var(--good-4)}
.hm-bad-1{background:var(--bad-1)}.hm-bad-2{background:var(--bad-2)}.hm-bad-3{background:var(--bad-3)}
.hm-neutral{background:var(--cell-neutral)}.hm-base{background:var(--surface-muted)}.hm-missing{background:var(--cell-missing);opacity:.5}
.hm-legend{display:flex;align-items:center;gap:4px;font-size:11px;color:var(--ink-3)}
.hm-swatch{width:11px;height:11px;border-radius:2px;display:inline-block}
.lb-peak{margin:0;align-self:center;font-family:${FONT_MONO};font-size:12px;color:var(--ink-2);font-variant-numeric:tabular-nums}
.lb-chart{width:100%;table-layout:fixed;border-collapse:separate;border-spacing:3px 0;border-bottom:1px solid var(--line)}
.lb-chart td{padding:0;vertical-align:bottom}
.lb-bar{cursor:default}.lb-bar:focus-visible{outline:none}
.lb-fill{display:block;width:100%;border-radius:4px 4px 0 0;outline:1px solid rgb(0 0 0 / 6%);outline-offset:-1px}
.lb-fill[data-level="1"]{background:var(--good-1)}.lb-fill[data-level="2"]{background:var(--good-2)}.lb-fill[data-level="3"]{background:var(--good-3)}.lb-fill[data-level="4"]{background:var(--good-4)}
.lb-bar:hover .lb-fill,.lb-bar:focus-visible .lb-fill{outline:2px solid var(--ink);outline-offset:-1px}
.filters{margin:0 0 16px;padding:12px 14px;border:1px solid var(--line);border-radius:10px;background:var(--surface)}
.filters[hidden]{display:none}
.filters legend{font-size:12px;font-weight:650;padding:0 6px;color:var(--ink-2)}
.filter-bar{display:flex;align-items:center;gap:8px;margin-bottom:8px;font-size:12px;color:var(--ink-2)}
.filter-bar span{margin-right:auto}
.filter-bar button{padding:2px 9px;border:1px solid var(--line);border-radius:6px;background:var(--surface-muted);color:var(--ink);font:inherit;cursor:pointer}
.filter-bar button:hover{background:var(--hover)}
.filter-selects{display:flex;flex-wrap:wrap;gap:8px 16px;font-size:12px;color:var(--ink-2)}
.filter-selects select{margin-left:4px;padding:2px 6px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--ink);font:inherit}
.pill-list{display:flex;flex-wrap:wrap;gap:6px}
.pill{display:inline-flex;align-items:center;gap:5px;padding:3px 9px 3px 7px;border:1px solid var(--line);border-radius:999px;font-size:12px;cursor:pointer;user-select:none;background:var(--bg)}
.pill:hover{background:var(--hover)}
.pill input{margin:0;accent-color:var(--accent)}
.pill:has(input:not(:checked)){opacity:.55}
.pill-count{font-family:${FONT_MONO};font-size:11px;color:var(--ink-3)}
.chart-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(310px,1fr));gap:12px;margin-bottom:16px}
.chart-card{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.chart-card[hidden],tr[hidden],.bar-row[hidden]{display:none}
.chart-head{display:flex;justify-content:space-between;align-items:flex-start;gap:8px}
.chart-head h4{margin:2px 0 0;font-size:13.5px;font-weight:600;line-height:1.3}
.chart-stat{display:flex;align-items:baseline;gap:6px;margin:4px 0 6px;font-family:${FONT_MONO};font-size:12px;color:var(--ink-2);font-variant-numeric:tabular-nums}
.chart-stat strong{color:var(--ink);font-size:13px}
.arrow{color:var(--ink-3)}
.trend-svg,.cb-svg{width:100%;height:auto;display:block;overflow:visible}
.cb-key{display:flex;flex-wrap:wrap;gap:4px 14px;margin:0;padding:0;list-style:none;align-self:center;font-size:12px;color:var(--ink-2)}
.cb-key li{display:inline-flex;align-items:center;gap:6px}
.cb-key-swatch{width:22px;height:6px;flex:none;overflow:visible}
.svg-axis{font-family:${FONT_MONO};font-size:9.5px;fill:var(--ink-3)}
.svg-epoch-tag{font-family:${FONT_MONO};font-size:9px;fill:var(--ink-3);font-weight:600}
.pt{cursor:pointer;transition:r .1s ease}
.pt:hover,.pt:focus-visible,.pt.is-sync{r:5;outline:none}
.two-col-charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px}
.insp-title{margin:3px 0 0;font-size:13.5px;font-weight:500}
.insp-meta{font-family:${FONT_MONO};font-size:12px;color:var(--ink-2)}
.insp-pane[hidden]{display:none}
.insp-section{margin:0 0 20px}
.insp-section>h4{margin:0 0 6px;font-size:13px;font-weight:650}
.ch-summary{margin:0 0 8px;font-size:12.5px;color:var(--ink-2)}
.ch-good{color:var(--accent);font-weight:600}.ch-bad{color:var(--danger);font-weight:600}
.change-table{width:100%;border-collapse:collapse;font-size:12.5px}
.change-table th,.change-table td{padding:5px 8px;border-bottom:1px solid var(--line);text-align:left}
.change-table thead th{font-size:11.5px;color:var(--ink-3);font-weight:600}
.change-table .num{width:1%;padding-left:18px;text-align:right;font-family:${FONT_MONO};font-variant-numeric:tabular-nums;white-space:nowrap}
.change-table .ch-group th{padding-top:14px;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--ink-3)}
.change-table .ch-group th.ch-good{color:var(--accent)}.change-table .ch-group th.ch-bad{color:var(--danger)}
.ch-metric{color:var(--ink)}
.ch-dim{display:inline-block;min-width:96px;font-family:${FONT_MONO};font-size:10.5px;color:var(--ink-3)}
.change-table .ch-arrow{color:var(--ink-3);padding-left:0;padding-right:0;width:1%}
.insp-notes{max-width:96ch;font-size:13.5px;line-height:1.6;color:var(--ink)}
.insp-notes p{margin:0 0 8px}
.insp-notes ul{margin:0 0 10px;padding-left:20px}
.insp-notes li{margin:0 0 4px}
.insp-notes code{background:var(--surface-muted);border-radius:4px;padding:1px 4px}
.bar-sql{display:block;margin:0 0 4px;font-size:11px;line-height:1.45;color:var(--ink-3);overflow-wrap:anywhere}
.hotspot-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px}
.hotspot-col h4{margin:0 0 8px;font-size:13px;font-weight:650}
.bar-row{margin-bottom:7px;cursor:default;border-radius:4px;padding:2px 4px}
.bar-row:hover,.bar-row:focus-visible{background:var(--hover);outline:none}
.bar-meta{display:flex;justify-content:space-between;gap:8px;font-size:11.5px;margin-bottom:3px}
.bar-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ink)}
.bar-num{font-family:${FONT_MONO};color:var(--ink-3);white-space:nowrap;font-variant-numeric:tabular-nums}
.bar-track{height:6px;background:var(--surface-muted);border-radius:999px;overflow:hidden;display:flex}
.bar-fill{background:var(--accent);height:100%;display:block}
.bar-fill-test{background:var(--chart-test);height:100%;display:block}
.area-row>summary{list-style:none;cursor:pointer}
.area-row>summary::-webkit-details-marker{display:none}
.area-row>summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.area-label{display:flex;align-items:center;gap:7px;min-width:0}
.area-caret{width:6px;height:6px;flex:none;margin:0 1px;border-right:1.5px solid var(--ink-3);border-bottom:1.5px solid var(--ink-3);transform:rotate(-45deg)}
.area-row[open]>summary .area-caret{transform:rotate(45deg)}
.area-endpoints{list-style:none;margin:0 0 10px 7px;padding:2px 0 2px 12px;border-left:2px solid var(--line);font-size:12px;line-height:1.6}
.area-endpoints li{display:flex;gap:8px}
.area-method{flex:none;width:7ch;color:var(--ink-3);font-weight:600}
.area-path{color:var(--ink);overflow-wrap:anywhere}
.section-api .two-col-charts{align-items:start}
.core-suites{display:flex;flex-direction:column;gap:18px}
.core-suite-name{margin:0;font-size:13px;font-weight:700;color:var(--ink)}
.core-suite>.muted{margin:0;font-size:12px}
.core-suite-row th{background:var(--surface-muted);color:var(--ink-2)}
.core-bars{display:flex;flex-direction:column;gap:12px}
.core-op-row{padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg)}
.core-op-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap}
.core-op-name{font-size:13px;font-weight:600;color:var(--ink)}
.core-bar-line{display:grid;grid-template-columns:48px 1fr 78px;align-items:center;gap:8px;margin-top:4px}
.core-bar-tag{font-family:${FONT_MONO};font-size:11px;color:var(--ink-3)}
.core-track{height:8px}
.core-bar-cell{min-width:120px;width:22%}
.core-bar-val{font-family:${FONT_MONO};font-size:11.5px;color:var(--ink-2);text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.data-table{width:100%;border-collapse:collapse;font-size:12.5px}
.data-table th,.data-table td{padding:7px 10px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}
.data-table th{font-size:11.5px;color:var(--ink-3);font-weight:600}
.data-table .num{text-align:right;font-family:${FONT_MONO};font-variant-numeric:tabular-nums}
.tooltip{position:absolute;top:0;left:0;z-index:100;max-width:340px;padding:5px 9px;border-radius:6px;background:var(--tooltip);color:var(--tooltip-ink);font:12px/1.45 ${FONT_SANS};pointer-events:none;box-shadow:0 4px 14px rgb(0 0 0 / 24%)}
.tooltip[hidden]{display:none}
footer{max-width:1180px;margin:0 auto;padding:0 20px 40px;font-size:12px;color:var(--ink-3);display:flex;justify-content:space-between;flex-wrap:wrap;gap:12px}
${renderExtraStyles()}
@media (max-width:700px){main{padding:20px 14px 44px}.change-table,.change-table tbody{display:block}.change-table thead{display:none}.change-table tr{display:grid;grid-template-columns:auto auto auto 1fr;align-items:baseline;column-gap:6px;padding:6px 0;border-bottom:1px solid var(--line)}.change-table td,.change-table th{padding:0;border:0}.change-table .ch-metric{grid-column:1/-1;margin-bottom:2px}.change-table .num{width:auto;padding:0;text-align:left}.change-table .num:last-child{justify-self:end}.change-table .ch-group{display:block;padding:12px 0 4px}.ch-dim{min-width:0;margin-right:6px}.chart-grid{grid-template-columns:1fr}.two-col-charts{grid-template-columns:1fr}}`;
}
