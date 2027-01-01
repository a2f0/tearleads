import { afterEach, beforeEach } from "bun:test";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../msw/server";

type HappyDomWindow = typeof window & {
  happyDOM: { setURL: (url: string) => void };
};

export function setHappyDomUrl(url: string): void {
  (window as HappyDomWindow).happyDOM.setURL(url);
}

function restoreHappyDomUrl(url: string): void {
  setHappyDomUrl(url);
  window.history.replaceState(null, "", url);
}

export function installHappyDomUrlReset(
  beforeUrlRestore: () => Promise<void> | void,
  afterUrlRestore?: () => Promise<void> | void,
): void {
  let previousUrl = window.location.href;
  beforeEach(() => {
    previousUrl = window.location.href;
  });
  afterEach(async () => {
    await beforeUrlRestore();
    restoreHappyDomUrl(previousUrl);
    await afterUrlRestore?.();
  }, MOCK_SERVER_RESET_TIMEOUT_MS);
}
