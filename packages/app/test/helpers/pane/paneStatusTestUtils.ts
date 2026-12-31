import invariant from "invariant";

export const publicKeyStatusPattern = /publicKey:\s*([0-9a-f]+)/u;

const STATUS_LABEL_KEYS: Record<string, string> = {
  Events: "events",
  ID: "id",
  Network: "network",
  "Peer User ID": "peerUserId",
  "Public Key": "publicKey",
  "SQLite Worker": "sqlite worker",
  Session: "session",
  "User ID": "userId",
  "Web Socket": "webSocket",
};

function getStatusLabelKey(label: string): string {
  return STATUS_LABEL_KEYS[label] ?? label;
}

// Flatten the rendered status table back to stable assertion keys.
export function flattenPaneStatusText(paneContent: Element): string {
  const rows = paneContent.querySelectorAll(".mini-app-info-table tr");
  if (rows.length === 0) {
    return paneContent.textContent ?? "";
  }
  return Array.from(rows)
    .map((row) => {
      const label = row.querySelector("th")?.textContent?.trim() ?? "";
      const value = row.querySelector("td")?.textContent?.trim() ?? "";
      return `${getStatusLabelKey(label)}: ${value}`;
    })
    .join("\n");
}

interface PaneRenderView {
  readonly baseElement: HTMLElement;
  readonly container: HTMLElement;
}

export function getPaneStatusText(view: PaneRenderView): string {
  const paneContent =
    view.container.querySelector(".pane-content") ??
    view.baseElement.querySelector(".pane-content");
  return paneContent ? flattenPaneStatusText(paneContent) : "";
}

export function getAllPaneStatusTexts(view: PaneRenderView): string[] {
  return Array.from(view.baseElement.querySelectorAll(".pane-content")).map(
    flattenPaneStatusText,
  );
}

export function getPanePublicKey(view: PaneRenderView): string {
  const match = publicKeyStatusPattern.exec(getPaneStatusText(view));
  invariant(match?.[1], "Expected pane public key.");
  return match[1];
}
