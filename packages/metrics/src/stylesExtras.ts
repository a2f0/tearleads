/**
 * Additional CSS rules for the Executive Pulse Overview strip, synchronized
 * time-series controls, vertical milestone markers, and the Checkpoint
 * Inspector `Compare A -> B` selector. Kept separate from `styles.ts` to keep
 * every stylesheet module well under source-shape byte budgets.
 */

import { FONT_MONO } from "./theme";

export function renderExtraStyles(): string {
  return `.badge-warn{background:rgb(154 103 0 / 15%);color:var(--warn)}
.pulse-strip{margin:0 0 20px;padding:14px 16px;background:var(--surface);border:1px solid var(--line);border-radius:12px}
.pulse-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px}
.pulse-title{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.pulse-title h2{margin:0;font-size:14px;font-weight:650;letter-spacing:-.01em}
.pulse-links{font-size:12px;color:var(--ink-3);font-family:${FONT_MONO}}
.pulse-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px}
.pulse-card{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border:1px solid var(--line);border-radius:9px;background:var(--bg);color:var(--ink);text-decoration:none;transition:border-color .12s ease,background-color .12s ease}
.pulse-card:hover,.pulse-card:focus-visible{border-color:var(--accent);background:var(--hover);text-decoration:none;outline:none}
.pulse-meta{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:2px;flex-wrap:wrap}
.pulse-fresh{font-family:${FONT_MONO};font-size:10.5px;color:var(--ink-3)}
.pulse-stale{font-size:10.5px}
.ts-toolbar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:0 0 16px;padding:9px 12px;border:1px solid var(--line);border-radius:10px;background:var(--surface);font-size:12px}
.ts-toolbar[hidden],#tab-epochs:checked~.shell .ts-toolbar,#tab-core:checked~.shell .ts-toolbar,#tab-reviews:checked~.shell .ts-toolbar{display:none}
.ts-group{display:inline-flex;align-items:center;gap:4px}
.ts-label{font-weight:600;color:var(--ink-2);margin-right:4px}
.ts-btn{padding:3px 9px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--ink-2);font:12px/1.3 ${FONT_MONO};cursor:pointer}
.ts-btn:hover{background:var(--hover);color:var(--ink)}
.ts-btn[aria-pressed="true"]{background:var(--ink);color:var(--bg);border-color:var(--ink)}
.ts-status{margin-left:auto;color:var(--ink-3);font-family:${FONT_MONO};font-size:11.5px}
.svg-ms-tag{font-family:${FONT_MONO};font-size:8.5px;fill:var(--ink-3);pointer-events:none}
.ms-marker[hidden],.svg-ms-tag[hidden],.cb-line-ma[hidden]{display:none}
.cp-compare-bar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 12px;margin-bottom:14px;border:1px solid var(--line);border-radius:8px;background:var(--bg);font-size:12px}
.cp-compare-bar[hidden]{display:none}
.cp-compare-bar label{display:inline-flex;align-items:center;gap:6px;font-weight:600;color:var(--ink-2)}
.cp-compare-bar select{padding:3px 7px;border:1px solid var(--line);border-radius:6px;background:var(--surface);color:var(--ink);font:12px/1.3 ${FONT_MONO};max-width:260px}
.cp-compare-bar button{padding:3px 9px;border:1px solid var(--line);border-radius:6px;background:var(--surface);color:var(--ink);font:12px/1.3 ${FONT_MONO};cursor:pointer}
.cp-compare-bar button:hover{background:var(--hover)}
.cp-compare-output{margin:0 0 18px;padding:12px 14px;border:1px solid var(--line);border-radius:8px;background:var(--bg)}
.cp-compare-output[hidden]{display:none}
.cp-compare-wire h5{margin:12px 0 6px;font-size:12px;font-weight:650;color:var(--ink-2)}`;
}
