import "./startupNotice.css";

type StartupNoticeStage = "loading" | "slow" | "failed";

const MESSAGES: Record<StartupNoticeStage, string> = {
  loading: "Loading Tearleads…",
  slow: "Loading is taking longer than usual. Check your connection, or try again.",
  failed:
    "Tearleads could not finish loading. Check your connection, then try again.",
};

/**
 * Replaces the blank page with one message, and a button that reloads once
 * waiting no longer helps. A reload also fetches the current index.html, which
 * names a file the server still has.
 */
export function showStartupNotice(
  container: HTMLElement,
  stage: StartupNoticeStage,
): void {
  const notice = document.createElement("div");
  notice.className = "startup-notice";
  notice.setAttribute("role", stage === "failed" ? "alert" : "status");
  const message = document.createElement("p");
  message.textContent = MESSAGES[stage];
  notice.append(message);
  if (stage !== "loading") {
    const retry = document.createElement("button");
    retry.className = "mini-app-button";
    retry.type = "button";
    retry.textContent = "Try again";
    retry.addEventListener("click", () => window.location.reload());
    notice.append(retry);
  }
  container.replaceChildren(notice);
}
