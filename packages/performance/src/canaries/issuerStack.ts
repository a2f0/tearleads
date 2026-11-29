/**
 * Reduces a stack taken where a request reaches `fetch` to the frames that
 * say who issued it.
 */

const transportFrame = "packages/api-client/src/";
const keptFrames = 6;

function repositoryFrames(rawStack: string): string[] {
  return rawStack
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.startsWith("at ") &&
        line.includes("/packages/") &&
        !line.includes("payloadAuditPreload") &&
        !line.includes("node_modules"),
    )
    .map((line) => line.replace(/\(?[^\s()]*\/(packages\/[^\s()]+)\)?/u, "$1"));
}

/**
 * The nearest repository frames above the API client's transport, joined
 * innermost first. Every request passes through the same four or five
 * transport frames, so keeping the innermost frames named no issuer. A
 * request the transport itself issues keeps its transport frames.
 */
export function issuerFrames(rawStack: string): string {
  const frames = repositoryFrames(rawStack);
  const callers = frames.filter((line) => !line.includes(transportFrame));
  return (callers.length > 0 ? callers : frames)
    .slice(0, keptFrames)
    .join(" <- ");
}
