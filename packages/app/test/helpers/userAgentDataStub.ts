/**
 * Gives the test navigator UA-CH, as Chromium has it, answering `answer`;
 * returns the hint lists asked for. Remove it with `removeUserAgentData`.
 */
export function stubUserAgentData(
  answer: () => Promise<NavigatorUAHighEntropyValues>,
): string[][] {
  const requests: string[][] = [];
  Object.defineProperty(navigator, "userAgentData", {
    configurable: true,
    value: {
      getHighEntropyValues: (hints: ReadonlyArray<string>) => {
        requests.push([...hints]);
        return answer();
      },
    },
  });
  return requests;
}

export function removeUserAgentData(): void {
  Reflect.deleteProperty(navigator, "userAgentData");
}
