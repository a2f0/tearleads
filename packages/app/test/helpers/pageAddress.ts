import { spyOn } from "bun:test";
import type { RestoreList } from "./undoAfterEach";

/** Puts the page at `address` (a path, or a whole URL) in place of where it was. */
export function openPageAt(address: string): void {
  const page = window as typeof window & {
    happyDOM: { setURL: (url: string) => void };
  };
  const { href } = new URL(address, "http://localhost");
  page.happyDOM.setURL(href);
  window.history.replaceState(null, "", href);
}

type HistoryUrl = string | URL | null | undefined;

/**
 * Collects the addresses pushed onto and replaced in the browser's history
 * until the test ends. The calls still go through. A replaced entry that keeps
 * its address is left out.
 */
export function recordHistory(restores: RestoreList): {
  readonly pushedUrls: HistoryUrl[];
  readonly replacedUrls: HistoryUrl[];
} {
  const pushedUrls: HistoryUrl[] = [];
  const replacedUrls: HistoryUrl[] = [];
  const { history } = window;
  const push = history.pushState.bind(history);
  const replace = history.replaceState.bind(history);
  restores.push(
    spyOn(history, "pushState").mockImplementation((data, unused, url) => {
      pushedUrls.push(url);
      push(data, unused, url);
    }),
    spyOn(history, "replaceState").mockImplementation((data, unused, url) => {
      if (url !== undefined) replacedUrls.push(url);
      replace(data, unused, url);
    }),
  );
  return { pushedUrls, replacedUrls };
}
