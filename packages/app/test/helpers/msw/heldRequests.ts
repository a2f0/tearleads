import { useTestApiAppHandlers } from "./server";

/**
 * Serves the test API, but keeps every request that `matches` picks from
 * reaching it until `release`. Later requests then pass at once.
 */
export function holdTestApiRequests(
  matches: (request: Request, path: string) => boolean | Promise<boolean>,
): { readonly heldCount: () => number; readonly release: () => void } {
  const gate = Promise.withResolvers<void>();
  let heldCount = 0;
  let isReleased = false;
  const holdIf = (isMatch: boolean) => {
    if (!isMatch) return undefined;
    heldCount += 1;
    return gate.promise;
  };
  useTestApiAppHandlers({
    holdRequest: (request) => {
      if (isReleased) return undefined;
      const match = matches(request, new URL(request.url).pathname);
      return typeof match === "boolean"
        ? holdIf(match)
        : match.then((isMatch) => holdIf(isMatch));
    },
  });
  return {
    heldCount: () => heldCount,
    release: () => {
      isReleased = true;
      gate.resolve();
    },
  };
}
