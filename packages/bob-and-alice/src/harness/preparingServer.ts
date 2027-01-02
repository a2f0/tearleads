/** How the engine reports what the server last answered 202. */
export const PREPARING_ERROR = "principal history preparation did not settle";

/** How long to leave a server that is still preparing before the next look. */
export const PREPARING_WAIT_MS = 100;

/**
 * What the API answers while it rebuilds policy history, for example after it
 * lost its cache. It has done nothing, and the device asks again by itself.
 */
export function preparingAnswer(progress = "test"): Response {
  return Response.json(
    {
      code: "principal_history_preparation_pending",
      committed: false,
      progressToken: progress,
    },
    { status: 202 },
  );
}
