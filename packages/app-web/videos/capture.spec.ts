import { mkdir } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  type TestInfo,
  test,
} from "@playwright/test";
import {
  preferWindowedScreenshotLayout,
  setStoredTheme,
  waitForBooted,
} from "../screenshots/appShell";
import { assertCalendarCaptureReady } from "../screenshots/calendarScreens";
import { seedExpectations, seedIdentity } from "../screenshots/continuity";
import { DETAIL_SCREENS } from "../screenshots/detailScreens";
import { openDocumentDetail } from "../screenshots/documentImages";
import { assertOrgManagerCaptureReady } from "../screenshots/orgManagerScreens";
import {
  assertAuthenticatedOrgManager,
  signInScreenshotIdentity,
} from "../screenshots/screenshotAuth";
import { importSeedIdentity } from "../screenshots/seedIdentity";
import {
  assembleCut,
  DEFAULT_FADE_MS,
  resolveVideosRoot,
} from "../scripts/assembleVideo";
import {
  BeatRecorder,
  closeAllWindows,
  openMaximizedWindow,
  openVideoNoteBlame,
  openVideoNoteHistory,
  stepVideoNoteHistory,
} from "./captureHelpers";
import { VIDEO_CUTS, type VideoCutId } from "./storyboard";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);

type ScreenAction = (scope: Page | Locator) => Promise<void>;

interface SceneStep {
  readonly beatId: string;
  readonly menuLabel: string;
  readonly prepare?: (window: Locator) => Promise<void>;
  /** Optional interactive action performed while the beat caption is live. */
  readonly onBeat?: (window: Locator) => Promise<void>;
}

function requireScreenAction(name: string): ScreenAction {
  const screen = DETAIL_SCREENS.find((candidate) => candidate.name === name);
  if (!screen) {
    throw new Error(`Missing screenshot screen helper "${name}".`);
  }
  return screen.open;
}

const openRecordBlame = requireScreenAction("record-blame");
const openNestedFolder = requireScreenAction("nested-folder-detail");

const SEEDED_DATA_TIMEOUT_MS = 60_000;

async function expectExplorerSeeded(window: Locator): Promise<void> {
  await expect(
    window
      .getByText(seedExpectations.driversLicense.title, { exact: true })
      .first(),
  ).toBeVisible({ timeout: SEEDED_DATA_TIMEOUT_MS });
}

async function prepareSeededDesktop(
  page: Page,
  apiBaseUrl: string,
): Promise<void> {
  preferWindowedScreenshotLayout(page);
  await page.goto("/");
  await waitForBooted(page);
  await importSeedIdentity(page, false, seedIdentity.identitySeedPhrase);
  await signInScreenshotIdentity(apiBaseUrl, page, false);
  await assertAuthenticatedOrgManager(page, false);

  await openMaximizedWindow(page, "Explorer", expectExplorerSeeded);
  await closeAllWindows(page);

  await setStoredTheme(page, "light");
  await page.reload();
  await waitForBooted(page, "assets");
  await signInScreenshotIdentity(apiBaseUrl, page, false);
  await assertAuthenticatedOrgManager(page, false);
}

async function saveRawRecording(
  page: Page,
  outputDir: string,
  cutId: VideoCutId,
): Promise<void> {
  const video = page.video();
  if (!video) {
    throw new Error(`Playwright video recording is disabled for "${cutId}".`);
  }
  await mkdir(outputDir, { recursive: true });
  await page.close();
  // saveAs waits for Playwright to flush and finalize the WebM stream.
  await video.saveAs(path.join(outputDir, "raw.webm"));
}

async function runVideoCut(
  context: BrowserContext,
  testInfo: TestInfo,
  cutId: VideoCutId,
  scenes: readonly SceneStep[],
): Promise<void> {
  const apiBaseUrl: unknown = Reflect.get(
    testInfo.project.metadata,
    "screenshotApiBaseUrl",
  );
  if (typeof apiBaseUrl !== "string") {
    throw new Error(
      `Missing screenshotApiBaseUrl for project "${testInfo.project.name}".`,
    );
  }
  const cut = VIDEO_CUTS[cutId];
  const videosRoot = resolveVideosRoot(REPO_ROOT);
  const outputDir = path.join(videosRoot, cut.id);

  // Create the page explicitly so recordingOriginMs aligns tightly with the
  // start of Playwright's video stream.
  const page = await context.newPage();
  const recordingOriginMs = Date.now();

  await prepareSeededDesktop(page, apiBaseUrl);
  const recorder = new BeatRecorder(page, cut, recordingOriginMs);

  for (const scene of scenes) {
    let activeWindow: Locator | undefined;
    await recorder.recordBeat(
      scene.beatId,
      async () => {
        await closeAllWindows(page);
        activeWindow = await openMaximizedWindow(
          page,
          scene.menuLabel,
          scene.prepare,
        );
      },
      scene.onBeat
        ? async () => {
            if (!activeWindow) {
              throw new Error(
                `Missing active window for beat "${scene.beatId}".`,
              );
            }
            await scene.onBeat?.(activeWindow);
          }
        : undefined,
    );
  }

  await recorder.writeArtifacts(outputDir);
  await saveRawRecording(page, outputDir, cut.id);
  assembleCut({
    cutId: cut.id,
    videosRoot,
    dryRun: false,
    fadeMs: DEFAULT_FADE_MS,
  });
}

const HERO_SCENES: readonly SceneStep[] = [
  {
    beatId: "hero-vault",
    menuLabel: "Explorer",
    prepare: expectExplorerSeeded,
  },
  {
    beatId: "hero-record",
    menuLabel: "Explorer",
    prepare: openDocumentDetail(seedExpectations.driversLicense),
  },
  {
    beatId: "hero-calendar",
    menuLabel: "Calendar",
    prepare: assertCalendarCaptureReady,
  },
  {
    beatId: "hero-authorship",
    menuLabel: "Explorer",
    prepare: openVideoNoteBlame,
  },
  {
    beatId: "hero-backup",
    menuLabel: "Backup / Restore",
    prepare: async (backup) => {
      await expect(
        backup.getByRole("button", { name: /Export/iu }).first(),
      ).toBeVisible({ timeout: 20_000 });
    },
  },
  { beatId: "hero-cta", menuLabel: "Explorer", prepare: expectExplorerSeeded },
];

const WALKTHROUGH_SCENES: readonly SceneStep[] = [
  {
    beatId: "walk-explorer",
    menuLabel: "Explorer",
    prepare: expectExplorerSeeded,
  },
  { beatId: "walk-nested", menuLabel: "Explorer", prepare: openNestedFolder },
  {
    beatId: "walk-note-blame",
    menuLabel: "Explorer",
    prepare: openVideoNoteBlame,
  },
  {
    beatId: "walk-note-history",
    menuLabel: "Explorer",
    prepare: openVideoNoteHistory,
    onBeat: stepVideoNoteHistory,
  },
  {
    beatId: "walk-record-blame",
    menuLabel: "Explorer",
    prepare: openRecordBlame,
  },
  {
    beatId: "walk-calendar",
    menuLabel: "Calendar",
    prepare: assertCalendarCaptureReady,
  },
  {
    beatId: "walk-org-grants",
    menuLabel: "Org Manager",
    prepare: async (window) => {
      await window.getByRole("button", { name: "Groups", exact: true }).click();
      await assertOrgManagerCaptureReady(window, "groups");
    },
    onBeat: async (window) => {
      await window.page().waitForTimeout(3_500);
      await window.getByRole("button", { name: "Grants", exact: true }).click();
      await assertOrgManagerCaptureReady(window, "grants");
    },
  },
  {
    beatId: "walk-closing",
    menuLabel: "Identity Manager",
    prepare: async (window) => {
      await expect(
        window.getByRole("button", { name: "Copy identity link", exact: true }),
      ).toBeVisible({ timeout: 20_000 });
    },
  },
];

test("capture hero-45s marketing cut", async ({ context }, testInfo) => {
  await runVideoCut(context, testInfo, "hero-45s", HERO_SCENES);
});

test("capture walkthrough-90s marketing cut", async ({ context }, testInfo) => {
  await runVideoCut(context, testInfo, "walkthrough-90s", WALKTHROUGH_SCENES);
});
