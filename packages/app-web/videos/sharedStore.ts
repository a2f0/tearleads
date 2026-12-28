import {
  assertSharedCaptureRecorded,
  VIDEO_CAPTURE_STORE,
} from "../screenshots/sharedStore";

/** Refuses a video capture into the shared store that `agent-tool videos capture` did not start. */
export function assertSharedVideoCaptureRecorded(
  repoRoot?: string,
  chain?: () => number[],
): void {
  assertSharedCaptureRecorded(repoRoot, chain, VIDEO_CAPTURE_STORE);
}

// Playwright's setup hook also guards direct CLI runs that skip prevideos.
export default function setupSharedVideoCapture(): void {
  assertSharedVideoCaptureRecorded();
}

if (import.meta.main) {
  assertSharedVideoCaptureRecorded();
}
