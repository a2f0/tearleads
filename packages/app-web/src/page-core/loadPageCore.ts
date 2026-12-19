import { fetchPageCore } from "./fetchPageCore";
import { showStartupNotice } from "./startupNotice";

/** A normal load finishes first, so the notice does not flash. */
const LOADING_NOTICE_DELAY_MS = 1_000;
const SLOW_NOTICE_DELAY_MS = 15_000;

/**
 * Loads the page core before any of the app runs. While that takes long, and
 * after it fails, the root element says so. A failure is also thrown, which
 * stops the app's modules and leaves the notice in place.
 */
export async function loadPageCore(
  url: string | undefined,
): Promise<WebAssembly.Module> {
  const container = document.getElementById("root");
  if (!url || !container) {
    throw new Error("The page core needs its URL and the root element.");
  }
  const timers = [
    setTimeout(
      () => showStartupNotice(container, "loading"),
      LOADING_NOTICE_DELAY_MS,
    ),
    setTimeout(
      () => showStartupNotice(container, "slow"),
      SLOW_NOTICE_DELAY_MS,
    ),
  ];
  const stopTimers = () => {
    for (const timer of timers) clearTimeout(timer);
  };
  try {
    const pageCore = await fetchPageCore(url);
    stopTimers();
    container.replaceChildren();
    return pageCore;
  } catch (error) {
    stopTimers();
    showStartupNotice(container, "failed");
    throw error;
  }
}
