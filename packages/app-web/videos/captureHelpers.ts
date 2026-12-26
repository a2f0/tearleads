import { mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { openWindowedApp, visiblePane } from "../screenshots/appShell";
import { seedExpectations } from "../screenshots/continuity";
import { openExplorerDocument } from "../screenshots/documentImages";
import { openItemInfo } from "../screenshots/getInfoScreens";
import { openExplorerFolder } from "../screenshots/householdScreens";
import { expectHistoryLanes } from "../screenshots/sharedRecordScreens";
import {
  buildTimelineManifest,
  type RawBeatTiming,
  renderSrt,
  renderVtt,
  type VideoBeat,
  type VideoCutDefinition,
  type VideoTimelineManifest,
} from "./storyboard";

const LOWER_THIRD_ID = "tearleads-marketing-lower-third";
const LOWER_THIRD_STYLE_ID = "tearleads-marketing-lower-third-style";

const LOWER_THIRD_CSS = `
  .test-system-banner {
    display: none !important;
  }
  #${LOWER_THIRD_ID} {
    position: fixed;
    left: 36px;
    bottom: 58px;
    z-index: 2147483647;
    max-width: 560px;
    padding: 14px 20px;
    border-radius: 12px;
    background: rgba(15, 23, 42, 0.9);
    border: 1px solid rgba(255, 255, 255, 0.16);
    box-shadow: 0 18px 42px rgba(0, 0, 0, 0.32);
    color: #f8fafc;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", sans-serif;
    pointer-events: none;
    opacity: 0;
    transform: translateY(10px);
    transition: opacity 260ms ease, transform 260ms ease;
  }
  #${LOWER_THIRD_ID}[data-visible="true"] {
    opacity: 1;
    transform: translateY(0);
  }
  #${LOWER_THIRD_ID} .mv-title {
    font-size: 18px;
    font-weight: 650;
    letter-spacing: -0.01em;
    line-height: 1.25;
  }
  #${LOWER_THIRD_ID} .mv-subtitle {
    margin-top: 3px;
    font-size: 13.5px;
    font-weight: 450;
    color: rgba(226, 232, 240, 0.92);
    line-height: 1.35;
  }
`;

async function showLowerThird(
  page: Page,
  title: string,
  subtitle: string,
): Promise<void> {
  await page.evaluate(
    ({ css, id, styleId, textTitle, textSubtitle }) => {
      if (!document.getElementById(styleId)) {
        const style = document.createElement("style");
        style.id = styleId;
        style.textContent = css;
        document.head.appendChild(style);
      }
      let card = document.getElementById(id);
      if (!card) {
        card = document.createElement("div");
        card.id = id;
        const heading = document.createElement("div");
        heading.className = "mv-title";
        const sub = document.createElement("div");
        sub.className = "mv-subtitle";
        card.append(heading, sub);
        document.body.appendChild(card);
      }
      const heading = card.querySelector(".mv-title");
      const sub = card.querySelector(".mv-subtitle");
      if (heading) heading.textContent = textTitle;
      if (sub) sub.textContent = textSubtitle;
      card.setAttribute("data-visible", "true");
    },
    {
      css: LOWER_THIRD_CSS,
      id: LOWER_THIRD_ID,
      styleId: LOWER_THIRD_STYLE_ID,
      textTitle: title,
      textSubtitle: subtitle,
    },
  );
}

async function hideLowerThird(page: Page): Promise<void> {
  await page.evaluate(
    ({ css, id, styleId }) => {
      if (!document.getElementById(styleId)) {
        const style = document.createElement("style");
        style.id = styleId;
        style.textContent = css;
        document.head.appendChild(style);
      }
      document.getElementById(id)?.setAttribute("data-visible", "false");
    },
    {
      css: LOWER_THIRD_CSS,
      id: LOWER_THIRD_ID,
      styleId: LOWER_THIRD_STYLE_ID,
    },
  );
}

/**
 * Opens a mini-app window, maximizes it, waits for loading spinners to finish,
 * runs an optional navigation action, and yields the active window locator.
 */
export async function openMaximizedWindow(
  page: Page,
  menuLabel: string,
  prepare?: (window: Locator) => Promise<void>,
): Promise<Locator> {
  await openWindowedApp(page, menuLabel);
  const pane = visiblePane(page);
  const window = pane.locator(".window").first();
  await window.waitFor({ state: "visible", timeout: 20_000 });
  await window.locator(".window-maximize").click();
  await window
    .getByText("Loading...")
    .first()
    .waitFor({ state: "hidden", timeout: 10_000 });
  if (prepare) {
    await prepare(window);
  }
  return window;
}

export async function closeAllWindows(page: Page): Promise<void> {
  const pane = visiblePane(page);
  const windows = pane.locator(".window");
  while ((await windows.count()) > 0) {
    await windows.first().locator(".window-close").click();
  }
  await expect(windows).toHaveCount(0);
}

function resolveSharedFamilyNote(): {
  folder: string;
  title: string;
  lines: readonly string[];
  writers: readonly string[];
} {
  const folder = seedExpectations.folders.find(({ grants }) =>
    grants.some(({ access }) => access === "write"),
  );
  const note = folder?.notes.find(({ authors }) => authors.length >= 2);
  if (!folder || !note) {
    throw new Error("Continuity dataset is missing a shared family note.");
  }
  return {
    folder: folder.name,
    title: note.title,
    lines: note.text.split("\n"),
    writers: ["You", ...note.authors],
  };
}

/**
 * Opens Document Info > Attribution for the seeded shared Family note. Verifies
 * every contributor line and per-writer legend badge without assuming CRDT
 * tie-break order.
 */
export async function openVideoNoteBlame(scope: Locator): Promise<void> {
  const shared = resolveSharedFamilyNote();
  await openExplorerFolder(scope, shared.folder, shared.title);
  await openItemInfo(scope, shared.title, "Type");
  await scope.getByRole("tab", { name: "Attribution", exact: true }).click();
  const prose = scope.locator(".explorer-blame-prose");
  for (const line of shared.lines) {
    await expect(prose).toContainText(line, { timeout: 60_000 });
  }
  const legend = scope.locator(".explorer-blame-legend-item");
  for (const writer of shared.writers) {
    const label = writer.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    await expect(
      legend.filter({ hasText: new RegExp(`^${label}$`, "u") }),
    ).toHaveCount(1, { timeout: 60_000 });
  }
  await expect(legend).toHaveCount(shared.writers.length, { timeout: 60_000 });
  await expect(scope.locator(".explorer-blame-run--unattributed")).toHaveCount(
    0,
  );
  await legend.last().scrollIntoViewIfNeeded();
}

/**
 * Opens the shared Family note's History timeline on its latest change so the
 * beat starts at the newest stop before stepping backward on screen.
 */
export async function openVideoNoteHistory(scope: Locator): Promise<void> {
  const shared = resolveSharedFamilyNote();
  await openExplorerFolder(scope, shared.folder, shared.title);
  await openExplorerDocument(scope, shared.title);
  await scope.getByRole("button", { name: "History", exact: true }).click();
  const timeline = scope.getByRole("region", { name: "History", exact: true });
  await expect(timeline).toBeVisible({ timeout: 30_000 });
  await expectHistoryLanes(timeline, shared.writers);
  await expect(
    timeline.locator(".explorer-document-history-position"),
  ).toHaveText(/^(\d+) \/ \1$/u, { timeout: 30_000 });
}

/**
 * Steps backward twice across History contributor stops while the lower-third
 * caption is visible on screen.
 */
export async function stepVideoNoteHistory(scope: Locator): Promise<void> {
  const timeline = scope.getByRole("region", { name: "History", exact: true });
  const position = timeline.locator(".explorer-document-history-position");
  const total = Number((await position.textContent())?.split(" / ")[1]);
  expect(total).toBeGreaterThanOrEqual(3);
  const prevButton = timeline.getByRole("button", {
    name: "Previous change",
    exact: true,
  });
  for (let step = 1; step <= 2; step += 1) {
    await scope.page().waitForTimeout(1_800);
    await expect(prevButton).toBeEnabled({ timeout: 10_000 });
    await prevButton.click();
    await expect(position).toHaveText(`${total - step} / ${total}`, {
      timeout: 30_000,
    });
    await expect(
      scope.locator(".explorer-document-history-view[aria-busy='false']"),
    ).toHaveCount(1, { timeout: 30_000 });
  }
  await timeline.locator(".explorer-document-history-caption").hover();
}

/**
 * Tracks exact wall-clock timing for each video beat relative to the browser
 * recording start, so `assembleVideo.ts` can trim pre-roll cleanly and align
 * subtitle cues to the rendered frames.
 */
export class BeatRecorder {
  private readonly rawBeats: RawBeatTiming[] = [];
  private clipStartMs: number | undefined;

  constructor(
    private readonly page: Page,
    private readonly cut: VideoCutDefinition,
    private readonly recordingOriginMs: number,
  ) {}

  private elapsedMs(): number {
    return Date.now() - this.recordingOriginMs;
  }

  private beatById(id: string): VideoBeat {
    const beat = this.cut.beats.find((candidate) => candidate.id === id);
    if (!beat) {
      throw new Error(`Unknown beat "${id}" for cut "${this.cut.id}".`);
    }
    return beat;
  }

  /**
   * Executes `prepare` (the pre-roll before Beat 1 is trimmed via
   * `clipStartMs`; later transitions remain visible in the continuous desktop
   * recording), reveals the beat's lower-third caption, runs any optional
   * on-beat `duringBeat` action, holds for the remainder of `beat.holdMs`, and
   * records exact start/end offsets.
   */
  async recordBeat(
    beatId: string,
    prepare: () => Promise<void>,
    duringBeat?: () => Promise<void>,
  ): Promise<void> {
    const beat = this.beatById(beatId);
    await hideLowerThird(this.page);
    await prepare();
    const rawStartMs = this.elapsedMs();
    if (this.clipStartMs === undefined) {
      this.clipStartMs = rawStartMs;
    }
    await showLowerThird(
      this.page,
      beat.lowerThirdTitle,
      beat.lowerThirdSubtitle,
    );
    if (duringBeat) {
      await duringBeat();
    }
    const remainingMs = beat.holdMs - (this.elapsedMs() - rawStartMs);
    if (remainingMs > 0) {
      await this.page.waitForTimeout(remainingMs);
    }
    const rawEndMs = this.elapsedMs();
    this.rawBeats.push({ beat, rawStartMs, rawEndMs });
  }

  async writeArtifacts(outputDir: string): Promise<VideoTimelineManifest> {
    if (this.clipStartMs === undefined) {
      throw new Error(`No beats recorded for cut "${this.cut.id}".`);
    }
    await hideLowerThird(this.page);
    const manifest = buildTimelineManifest(
      this.cut,
      this.clipStartMs,
      this.rawBeats,
    );
    await mkdir(outputDir, { recursive: true });
    await Promise.all([
      writeFile(
        path.join(outputDir, "timeline.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        "utf8",
      ),
      writeFile(
        path.join(outputDir, "captions.srt"),
        renderSrt(manifest.beats),
        "utf8",
      ),
      writeFile(
        path.join(outputDir, "captions.vtt"),
        renderVtt(manifest.beats),
        "utf8",
      ),
    ]);
    return manifest;
  }
}
